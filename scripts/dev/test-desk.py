#!/usr/bin/env python3
"""Share a real screen through a real NeroNet mesh and use it from a real browser (ADR 0057).

The network is that of test-nerofs-joint.py: a control plane and three hosts in network namespaces. The first has an X
server and neronet-desk; on the second a browser runs; the third is a device that stands for nobody.

  nobody      a device without a person, and a person who was not named, get no picture and raise no question
  no          Enter on the question, pressed by somebody who was typing, refuses; so does a quick second try
  watch       the screen is seen, what the viewer types does not arrive
  control     what is typed in the browser arrives in a program on the shared computer
  phone       so does what a phone's keyboard gives, which says what was typed and not which key
  clipboard   what is copied on the shared computer does not go out
  end         the window on the shared screen ends the visit when it is told to, and not by a key the visitor types
  other way   the port is closed beside the overlay
  cut-off     a rule taken away and a person taken back each end an open visit within CUT_LIMIT seconds
  easy        without a flag: the console names who may ask, the program starts the screen server itself on a socket and
              no port, taking the name back ends the visit, and closing its window ends all of it
  wire        what was typed never crosses the wire in the clear
  wayland     the question, watching, typing, the clipboard and the end again on a Wayland desktop (sway), with wayvnc
              and, where it is installed, with TigerVNC's w0vncserver

Run as root on a disposable machine with an empty database, like the other test. Needs what that one needs without the
NFS client, and tigervnc (Xtigervnc, vncpasswd), openbox, xterm, zenity, xdotool, xclip, x11vnc and playwright for node;
for Wayland sway, foot, wayvnc, wtype, wlrctl, wl-clipboard and dbus-run-session, and for w0vncserver xdg-desktop-portal.

  DATABASE_URL=... VALKEY_URL=... scripts/dev/test-desk.py --node ./sovereign-node --desk ./neronet-desk
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('joint', HERE / 'test-nerofs-joint.py')
joint = importlib.util.module_from_spec(spec)
spec.loader.exec_module(joint)
check, until, inside, CUT_LIMIT = joint.check, joint.until, joint.inside, joint.CUT_LIMIT

PORT = 7610
DISPLAY = ':77'
SCREEN = {**os.environ, 'DISPLAY': DISPLAY, 'LC_ALL': 'C.UTF-8'}
# Where the buttons of the question are, counted with Tab from the one that has the focus, "Reject".
TO_ALLOW, TO_WATCH = 1, 2


class Browser:
    """desk-browser.mjs in the network namespace of a host: one line of JSON for a command, one for its answer."""
    def __init__(self, lab, host):
        self.process = subprocess.Popen(
            inside(host, 'node', HERE / 'desk-browser.mjs', f"http://{lab.address['server']}:{PORT}/"),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            env={k: v for k, v in os.environ.items() if not k.lower().endswith('_proxy')})

    def do(self, command, **values):
        self.process.stdin.write(json.dumps({'do': command, **values}) + '\n')
        self.process.stdin.flush()
        line = self.process.stdout.readline()
        if not line:
            raise RuntimeError(f'the browser died at {command}')
        answer = json.loads(line)
        if 'error' in answer:
            raise RuntimeError(f"browser, {command}: {answer['error']}")
        return answer.get('value')

    def close(self):
        self.process.stdin.close()
        self.process.wait(20)


def xdotool(*args):
    return subprocess.run(['xdotool', *map(str, args)], env=SCREEN, capture_output=True, text=True)


def search(*args):
    """The windows found. xdotool gives up with an X error when any window closes during its search: that is not 'none'."""
    for _ in range(20):
        found = xdotool('search', *args)
        if 'X Error' not in found.stderr:
            return found.stdout.split()
        time.sleep(0.05)
    raise RuntimeError(f'the windows could not be listed: {found.stderr}')


def window():
    return search('--onlyvisible', '--name', '^NeroNet$')


def press_in_window(*keys):
    if until(window, 10) is None:
        raise RuntimeError('no window came up on the shared screen')
    time.sleep(3.5)  # a yes in the first moment does not count
    xdotool('windowactivate', '--sync', window()[-1])
    for key in keys:
        xdotool('key', key)
        time.sleep(0.2)


def answer(tabs):
    press_in_window(*['Tab'] * tabs, 'space')


def end_from_the_screen():
    """Tick the box and press the button. By keys, because where they are depends on the version of zenity."""
    press_in_window('Tab', 'space', 'Tab', 'Tab', 'space')


def screen_up(lab):
    password = lab.work / 'vnc.txt'
    password.write_text('k3y4test')
    password.chmod(0o600)
    with open(lab.work / 'vnc.bin', 'wb') as out:
        subprocess.run(['vncpasswd', '-f'], input=b'k3y4test\n', stdout=out, check=True)
    (lab.work / 'vnc.bin').chmod(0o600)
    lab.start('screen', inside('server', 'Xtigervnc', DISPLAY, '-geometry', '1280x800', '-depth', '24',
                               '-SecurityTypes', 'VncAuth', '-PasswordFile', lab.work / 'vnc.bin', '-localhost',
                               '-rfbport', '5900'))
    if until(lambda: xdotool('getdisplaygeometry').returncode == 0, 15) is None:
        raise RuntimeError('the X server did not start')
    lab.start('openbox', ['openbox'], env=SCREEN)
    lab.start('xterm', ['xterm', '-geometry', '100x30+40+40', '-fa', 'Monospace', '-fs', '14', '-title', 'typing',
                        '-e', 'sh', '-c', f"cat > {lab.work / 'typed.txt'}"], env=SCREEN)
    if until(lambda: search('--name', '^typing$'), 15) is None:
        raise RuntimeError('the program to type in did not start')


def desk_up(lab, *arguments, alone=False):
    if not alone and '-screen' not in arguments:
        arguments = ('-screen', '127.0.0.1:5900', *arguments)
    if '127.0.0.1:5900' in arguments:
        arguments = ('-password-file', lab.work / 'vnc.txt', *arguments)
    lab.start('desk', inside(
        'server', lab.options.desk, '-port', PORT, '-whois-socket', lab.work / 'server.sock',
        '-owner-devices', lab.work / 'owners.json', *arguments), env=SCREEN)
    if until(lambda: lab.opens('allowed', PORT), 30) is None:
        raise RuntimeError('neronet-desk did not listen within 30 s')


def restart_desk(lab, *arguments):
    lab.stop('desk')
    desk_up(lab, *arguments)


def typed(lab):
    return (lab.work / 'typed.txt').read_text(encoding='utf-8')


def focus_typing():
    xdotool('windowactivate', '--sync', search('--name', '^typing$')[0])


def visits(lab):
    return [json.loads(line) for line in (lab.work / 'desk.log').read_text().splitlines() if line.startswith('{')]


def test(lab):
    pictures = lab.options.pictures
    who = lab.api('GET', '/auth/me')
    who = who.get('user', who)['id']
    person = f"/nodes/{lab.node_id['allowed']}/person"
    rule = lab.api('POST', '/acl/rules', {
        'source_cidr': '100.64.0.0/10', 'destination_cidr': f"{lab.address['server']}/32", 'protocol': 'TCP',
        'port_start': PORT, 'port_end': PORT, 'action': 'ACCEPT', 'priority': 10, 'description': 'desk'})['rule']['id']
    screen_up(lab)
    anna = ('-ask', f'{who}=Anna')
    desk_up(lab, '-ask', 'usr-somebody-else=Bo')

    def page(host):
        return subprocess.run(inside(host, 'curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '5',
                                     '--noproxy', '*', f"http://{lab.address['server']}:{PORT}/"),
                              capture_output=True, text=True).stdout

    check('a device without a person gets nothing', page('allowed') == '000', page('allowed'))
    lab.api('PUT', person, {'user_id': who})
    check('it gets the page once it has one', until(lambda: page('allowed') == '200', CUT_LIMIT) is not None)
    check('and the other device still nothing', page('other') == '000', page('other'))
    itself = subprocess.run(inside('server', 'curl', '-s', '--max-time', '3', '--noproxy', '*',
                                   f"http://{lab.address['server']}:{PORT}/"), capture_output=True).returncode
    check('programs of the shared computer itself get nothing', itself != 0, f'curl {itself}')
    beside = subprocess.run(inside('allowed', 'curl', '-s', '--max-time', '3', '--noproxy', '*',
                                   f"http://{joint.HOSTS['server']}:{PORT}/"), capture_output=True).returncode
    check('beside the overlay the port is closed', beside == 7, f'curl {beside}')

    browser = Browser(lab, 'allowed')
    try:
        said = browser.do('connect')
        check('a person who was not named is told so', 'have access to this computer' in said, said)
        check('and no question comes up', not window())

        restart_desk(lab, *anna)
        browser.do('reload')
        browser.do('connect', wait='Waiting for approval on the computer')
        if pictures:
            until(window, 10)
            time.sleep(1)
            subprocess.run(['scrot', '-o', pictures / 'question.png'], env=SCREEN, check=True)
            browser.do('picture', path=str(pictures / 'waiting.png'))
        press_in_window('Return')
        said = browser.do('ended')
        check('Enter refuses', 'Request not approved' in said, said)
        said = browser.do('connect')
        check('a second try at once does not ask again', 'try again in 1 min' in said and not window(), said)

        restart_desk(lab, *anna)
        browser.do('reload')
        browser.do('connect', wait='Waiting for approval on the computer')
        until(window, 10)
        xdotool('key', 'Tab')
        xdotool('key', 'space')
        time.sleep(1)
        check('a yes typed the moment the question comes up does not count', visits(lab)[-1]['event'] == 'asked')
        browser.do('reload')
        check('hanging up takes the question away', until(lambda: not window(), 5) is not None)
        said = browser.do('connect')
        check('and it cannot be raised again at once', 'try again in 1 min' in said and not window(), said)

        restart_desk(lab, *anna)
        browser.do('reload')
        browser.do('connect', wait='Waiting for approval on the computer')
        answer(TO_WATCH)
        check('watching: the picture arrives', browser.do('seen') > 20)
        check('the page says that this is only watching', 'View only' in browser.do('mode'))
        until(window, 10)  # it takes the focus when it comes up, and would swallow what is typed
        time.sleep(1)
        focus_typing()
        browser.do('type', text='from-a-watcher\n', force=True)
        time.sleep(1.5)
        check('what a watcher types does not arrive, even around the page', typed(lab) == '', repr(typed(lab)))
        check('the shared screen says who is there', len(window()) == 1)
        end_from_the_screen()
        said = browser.do('ended')
        check('the button on the shared screen ends the visit', 'Session ended on the remote computer' in said, said)

        with lab.captured('desk') as wire:
            browser.do('connect', wait='Waiting for approval on the computer')
            answer(TO_ALLOW)
            browser.do('seen')
            until(window, 10)
            time.sleep(1)
            browser.do('type', text='typed into the window \n')
            browser.do('press', key='Escape')
            time.sleep(1.5)
            check('typing into the window that shows the visit neither ends the visit nor hides it',
                  len(window()) == 1 and visits(lab)[-1]['event'] == 'opened')
            focus_typing()
            browser.do('type', text='Hello from the browser 123\n')
            arrived = until(lambda: typed(lab) == 'Hello from the browser 123\n', 5)
            check('control: what is typed arrives', arrived is not None, repr(typed(lab)))
            subprocess.run(['xclip', '-selection', 'clipboard'], input=b'copied-secret-42', env=SCREEN, check=True)
            subprocess.run(['xclip', '-selection', 'primary'], input=b'copied-secret-42', env=SCREEN, check=True)
            time.sleep(1.5)
            check('what is copied there does not come here', not browser.do('received', text='copied-secret-42'))
        check('nothing of the page crosses the wire in the clear',
              wire.stat().st_size > 20_000 and not joint.contains(wire, b'RFB 003.008')
              and not joint.contains(wire, b'GET /screen'), f'{wire.stat().st_size >> 10} KiB')
        if pictures:
            browser.do('picture', path=str(pictures / 'control.png'))
        browser.do('phone')
        browser.do('type like a phone', text='perch\u00e9x')
        if pictures:
            browser.do('picture', path=str(pictures / 'control-phone.png'))
        browser.do('computer')
        arrived = until(lambda: typed(lab).endswith('123\nperch\u00e9\n'), 5)
        check('what a phone types arrives, the delete key too', arrived is not None, repr(typed(lab)))

        start = time.monotonic()
        lab.api('PUT', person, {'user_id': None})
        said = browser.do('ended')
        took = time.monotonic() - start
        check('a person taken back loses the open visit', 'access' in said and took <= CUT_LIMIT, f'{took:.1f} s: {said}')

        lab.api('PUT', person, {'user_id': who})
        restart_desk(lab, '-owner', f'{who}=Anna')
        until(lambda: page('allowed') == '200', CUT_LIMIT)
        browser.do('connect', wait='Waiting for approval on the computer')
        answer(TO_ALLOW)
        check('a new device of the owner is asked about once', browser.do('seen') > 20 and not visits(lab)[-1]['without_asking'])
        restart_desk(lab, '-owner', f'{who}=Anna')
        browser.do('ended')
        until(lambda: page('allowed') == '200', CUT_LIMIT)
        browser.do('connect', wait=None)
        check('after that the owner is not asked', browser.do('seen') > 20 and visits(lab)[-1]['without_asking'])

        # The way of the guide for a screen that is already there: x11vnc on a socket only this account can open.
        socket = lab.work / 'screen.sock'
        lab.start('x11vnc', inside('server', 'x11vnc', '-display', DISPLAY, '-unixsock', socket, '-rfbport', '0', '-nopw',
                                   '-forever', '-shared', '-noxdamage'), env=SCREEN)
        if until(socket.exists, 15) is None:
            raise RuntimeError('x11vnc did not start')
        restart_desk(lab, '-owner', f'{who}=Anna', '-screen', socket)
        said = browser.do('ended')
        check('the page says that the computer stopped sharing', 'Screen sharing stopped' in said, said)
        until(lambda: page('allowed') == '200', CUT_LIMIT)
        browser.do('connect', wait=None)
        check('x11vnc on a socket: the picture arrives', browser.do('seen') > 20)
        focus_typing()
        browser.do('type', text='again\n')
        arrived = until(lambda: typed(lab).endswith('\nagain\n'), 5)
        check('x11vnc on a socket: what is typed arrives', arrived is not None, repr(typed(lab)))
        subprocess.run(['xclip', '-selection', 'clipboard'], input=b'copied-secret-43', env=SCREEN, check=True)
        time.sleep(2)
        check('x11vnc on a socket: the clipboard stays', not browser.do('received', text='copied-secret-43'))

        lab.stop('desk')
        lab.stop('x11vnc')
        easy(lab, browser, who, page)
        desk_up(lab, '-owner', f'{who}=Anna')
        until(lambda: page('allowed') == '200', CUT_LIMIT)
        browser.do('reload')
        browser.do('connect', wait=None)
        browser.do('seen')

        lab.api('PUT', f'/acl/rules/{rule}', {'source_cidr': f"{lab.address['other']}/32"})
        start = time.monotonic()
        # A move of the pointer makes the picture change; when none comes any more, the access is gone.
        cut = until(lambda: not browser.do('alive'), CUT_LIMIT + 10)
        check('a rule taken away stops the picture', cut is not None and time.monotonic() - start <= CUT_LIMIT + 2,
              f'{cut and round(cut, 1)} s')
        freed = until(lambda: visits(lab)[-1]['event'] == 'ended', 60)
        check('and the visit is closed on the shared computer', freed is not None, f'{freed and round(freed, 1)} s')
        lab.api('PUT', f'/acl/rules/{rule}', {'source_cidr': '100.64.0.0/10'})
        lab.stop('desk')
        wayland(lab, browser, anna)
    finally:
        browser.close()
    print('    the record:', *(f"{v['event']} {v.get('reason', '')}".strip() for v in visits(lab)), sep='\n      ')


def easy(lab, browser, who, page):
    """What somebody does who has no terminal: choose the person in the console, open the program from the menu."""
    runtime = lab.work / 'session'
    runtime.mkdir(mode=0o700)
    environment = {**SCREEN, 'XDG_RUNTIME_DIR': str(runtime), 'XDG_SESSION_TYPE': 'x11'}
    program = inside('server', lab.options.desk, '-whois-socket', lab.work / 'server.sock')

    def ports():
        listening = subprocess.run(inside('server', 'ss', '-Hltn'), capture_output=True, text=True, check=True).stdout
        return {line.split()[3].replace('%nero0', '') for line in listening.splitlines()}

    def home():
        return search('--onlyvisible', '--name', '^NeroNet - Screen sharing$')

    def picture(name):
        if lab.options.pictures:
            subprocess.run(['scrot', '-o', lab.options.pictures / name], env=SCREEN, check=False)

    service = lab.api('POST', '/services', {'node_id': lab.node_id['server'], 'name': 'Studio', 'kind': 'desktop',
                                            'port': PORT, 'access': []})['service']['id']
    before = ports()
    lab.start('desk', program, env=environment)
    check('easy: a window says how things stand', until(home, 15) is not None)
    check('easy: nobody was chosen, so nobody gets the page', page('allowed') == '000', page('allowed'))
    picture('easy-nobody.png')
    chosen = lab.api('POST', f'/services/{service}/access', {'subject': 'user', 'id': who, 'minutes': None})
    check('easy: the person chosen in the console gets it', until(lambda: page('allowed') == '200', CUT_LIMIT) is not None)
    browser.do('reload')
    browser.do('connect', wait='Waiting for approval on the computer')
    until(window, 10)
    picture('easy-question.png')
    answer(TO_ALLOW)
    check('easy: the picture arrives after a yes', browser.do('seen') > 20)
    opened = sorted(ports() - before)
    check('easy: no port but the one on the overlay', opened == [f"{lab.address['server']}:{PORT}"], str(opened))
    again = subprocess.Popen([str(c) for c in program], env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    said = again.stderr.readline()
    check('easy: a second start says that the screen is shared already', 'shared already' in said, said)
    again.kill()
    again.wait()

    access = chosen['access']['id'] if 'access' in chosen else chosen['id']
    start = time.monotonic()
    lab.api('DELETE', f'/services/{service}/access/{access}')
    over = until(lambda: visits(lab)[-1]['event'] == 'ended', CUT_LIMIT + 5)
    check('easy: taking the person back in the console ends the visit',
          over is not None and visits(lab)[-1]['reason'] == 'access-ended' and time.monotonic() - start <= CUT_LIMIT,
          f"{over and round(over, 1)} s: {visits(lab)[-1]}")
    time.sleep(10)  # the window is replaced once the change has lasted, and a key in its first moment does not count
    picture('easy-taken-back.png')
    xdotool('windowactivate', '--sync', home()[-1])
    xdotool('key', 'space')
    process = lab.processes['desk']
    ended = until(lambda: process.poll() is not None, 10)
    check('easy: closing the window ends the sharing', ended is not None and process.returncode == 0, str(process.returncode))
    check('easy: and nothing of it is left', ports() == before and not list(runtime.glob('neronet-desk/*.sock')),
          str([*runtime.glob('neronet-desk/*')]))
    lab.stop('desk')
    lab.api('DELETE', f'/services/{service}')


def wayland(lab, browser, anna):
    """The same program on a desktop without X. The keys of the person at the screen come from wtype."""
    runtime = lab.work / 'wayland'
    runtime.mkdir(mode=0o700)
    written = lab.work / 'typed-wayland.txt'
    for name in ('DISPLAY', 'WAYLAND_DISPLAY', 'SWAYSOCK'):
        SCREEN.pop(name, None)
    SCREEN.update(XDG_RUNTIME_DIR=str(runtime), GSK_RENDERER='cairo', WLR_BACKENDS='headless', WLR_RENDERER='pixman',
                  WLR_LIBINPUT_NO_DEVICES='1', SWAYSOCK=str(runtime / 'sway.sock'))
    config = lab.work / 'sway.conf'
    config.write_text('output HEADLESS-1 resolution 1280x800\nxwayland disable\n')
    lab.start('sway', ['dbus-run-session', 'sway', '-c', config], env=SCREEN)
    if until(lambda: list(runtime.glob('wayland-*')), 15) is None:
        raise RuntimeError('the Wayland desktop did not start')
    SCREEN['WAYLAND_DISPLAY'] = next(p.name for p in runtime.glob('wayland-*') if p.suffix != '.lock')

    def run(*command, **more):
        return subprocess.run(command, env=SCREEN, capture_output=True, text=True, **more).stdout

    def windows(title):
        def names(node):
            yield node.get('name')
            for inner in node.get('nodes', []) + node.get('floating_nodes', []):
                yield from names(inner)
        return list(names(json.loads(run('swaymsg', '-t', 'get_tree')))).count(title)

    def press(*keys):
        if until(lambda: windows('NeroNet'), 10) is None:
            raise RuntimeError('no window came up on the Wayland desktop')
        time.sleep(3.5)
        run('swaymsg', '[title="^NeroNet$"]', 'focus')
        # In one go, and not at once: a keyboard that has just come up loses its first key.
        run('wtype', *(part for key in keys for part in ('-s', '300', '-k', key)))

    lab.start('foot', ['foot', '--title', 'typing', '--override', 'locked-title=yes', 'sh', '-c', f'cat > {written}'], env=SCREEN)
    if until(lambda: windows('typing'), 15) is None:
        raise RuntimeError('the program to type in did not start on Wayland')
    servers = {'wayvnc': lambda socket: ['wayvnc', '-u', socket],
               'w0vncserver': lambda socket: ['dbus-run-session', 'w0vncserver', '-rfbport', '-1', '-rfbunixpath', socket,
                                              '-SecurityTypes', 'None']}
    for name, command in servers.items():
        if name == 'w0vncserver' and not shutil.which(name):
            print(f'skip  Wayland, {name}: not installed')
            continue
        socket = runtime / f'{name}.sock'
        lab.start(name, command(socket), env=SCREEN)
        if until(socket.exists, 15) is None:
            raise RuntimeError(f'{name} did not start')
        before = written.read_text()
        desk_up(lab, *anna, '-screen', socket)
        browser.do('reload')
        browser.do('connect', wait='Waiting for approval on the computer')
        press('Tab', 'Tab', 'space')
        check(f'Wayland, {name}: the picture arrives', browser.do('seen') > 20)
        until(lambda: windows('NeroNet'), 10)
        time.sleep(1)
        run('swaymsg', '[title="^typing$"]', 'focus')
        browser.do('type', text='from-a-watcher\n', force=True)
        time.sleep(1.5)
        check(f'Wayland, {name}: a watcher types nothing',
              'View only' in browser.do('mode') and written.read_text() == before, repr(written.read_text()))
        press('Tab', 'space', 'Tab', 'Tab', 'space')
        said = browser.do('ended')
        check(f'Wayland, {name}: the button on the shared screen ends the visit', 'Session ended on the remote computer' in said, said)
        browser.do('connect', wait='Waiting for approval on the computer')
        press('Tab', 'space')
        browser.do('seen')
        until(lambda: windows('NeroNet'), 10)
        time.sleep(1)
        run('swaymsg', '[title="^typing$"]', 'focus')
        # w0vncserver types on the layout of the desktop's keyboard. Here that is the one of wtype, which has only the
        # keys it just pressed; wlrctl leaves a whole one behind, as a real keyboard would.
        run('wlrctl', 'keyboard', 'type', '\n')
        before = written.read_text() if until(lambda: written.read_text() == before + '\n', 5) else before
        browser.do('type', text='wayland 123')
        browser.do('press', key='Shift+W')  # these servers go by the key, so Shift has to be held like by a person
        browser.do('type', text='\n')
        arrived = until(lambda: written.read_text() == before + 'wayland 123W\n', 5)
        check(f'Wayland, {name}: what is typed arrives', arrived is not None, repr(written.read_text()))
        browser.do('phone')
        browser.do('type like a phone', text='Phonex')
        browser.do('computer')
        arrived = until(lambda: written.read_text() == before + 'wayland 123W\nPhone\n', 5)
        check(f'Wayland, {name}: what a phone types arrives', arrived is not None, repr(written.read_text()))
        subprocess.run(['wl-copy', 'copied-secret-44'], env=SCREEN, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(2)
        check(f'Wayland, {name}: the clipboard stays', not browser.do('received', text='copied-secret-44'))
        if lab.options.pictures:
            browser.do('picture', path=str(lab.options.pictures / f'wayland-{name}.png'))
        lab.stop(name)
        said = browser.do('ended')
        check(f'Wayland, {name}: the page says that the screen went away', 'stopped sending its screen' in said, said)
        lab.stop('desk')

    desk_up(lab, *anna, alone=True)
    check('Wayland, without a flag: a window says how things stand',
          until(lambda: windows('NeroNet - Screen sharing'), 15) is not None)
    browser.do('reload')
    browser.do('connect', wait='Waiting for approval on the computer')
    press('Tab', 'space')
    check('Wayland, without a flag: the picture arrives', browser.do('seen') > 20)
    lab.stop('desk')
    left = subprocess.run(['pgrep', '-a', 'wayvnc'], capture_output=True, text=True).stdout
    check('Wayland, without a flag: the screen server is gone', not left, left)


def main():
    parser = argparse.ArgumentParser(description='Remote desktop through the mesh')
    parser.add_argument('--node', type=Path, required=True, help='sovereign-node binary')
    parser.add_argument('--desk', type=Path, required=True, help='neronet-desk binary')
    parser.add_argument('--pictures', type=Path, help='directory for pictures of both screens (needs scrot)')
    options = parser.parse_args()
    if options.pictures:
        options.pictures = options.pictures.resolve()
        options.pictures.mkdir(parents=True, exist_ok=True)
    options.node, options.desk = options.node.resolve(), options.desk.resolve()
    if os.geteuid() != 0:
        sys.exit('run as root on a disposable machine: it creates interfaces and namespaces')
    for tool in ('Xtigervnc', 'vncpasswd', 'openbox', 'xterm', 'zenity', 'xdotool', 'xclip', 'x11vnc', 'tcpdump', 'curl',
                 'sway', 'foot', 'wayvnc', 'wtype', 'wlrctl', 'wl-copy', 'dbus-run-session'):
        if not shutil.which(tool):
            sys.exit(f'{tool} is missing')
    for variable in ('DATABASE_URL', 'VALKEY_URL'):
        if variable not in os.environ:
            sys.exit(f'{variable} is not set')
    with tempfile.TemporaryDirectory(prefix='desk-') as directory:
        lab = joint.Lab(options, Path(directory))
        done = False
        try:
            lab.network_up()
            lab.control_plane_up()
            lab.nodes_up()
            test(lab)
            done = True
        finally:
            if not done or joint.failures:
                if options.pictures:
                    subprocess.run(['scrot', '-o', options.pictures / 'at-the-end.png'], env=SCREEN, check=False)
                for log in sorted(lab.work.glob('*.log')):
                    print(f'--- {log.name}\n' + '\n'.join(log.read_text(errors='replace').splitlines()[-25:]))
            for name in reversed(list(lab.processes)):
                lab.stop(name)
            lab.network_down()
    if joint.failures:
        sys.exit(f'{len(joint.failures)} failed: ' + '; '.join(joint.failures))


if __name__ == '__main__':
    main()

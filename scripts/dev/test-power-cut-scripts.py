#!/usr/bin/env python3
"""Cuts the power before every single command of the scripts that change files on a server, then starts them again.

    sudo python3 scripts/dev/test-power-cut-scripts.py

The scripts run as they are, but for their folders, which are moved to a disk that forgets (power_disk.py). In front of
the commands they call stand others that count, and cut the power at the one whose turn it is. Checked: what the
services read is whole and belongs together after every cut, and the next run ends well. Needs root; no containers.
"""
import grp
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading

sys.dont_write_bytecode = True
from power_disk import Disk  # noqa: E402

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
COUNTED = 'cat chmod cp find install ln mkdir mktemp mv rm rmdir sync'.split()
cuts = failures = 0


def check(what, good, detail=''):
    global failures
    if not good:
        failures += 1
        print(f'FAIL  {what}  {detail}'.rstrip())


class Lab:
    def __init__(self, folder):
        self.folder = folder
        self.disk = Disk(folder, 64)
        self.root = self.disk.path
        self.bin, self.log = folder / 'bin', folder / 'log'
        self.bin.mkdir()
        for name in COUNTED:
            self.stand_in(name, f'exec {shutil.which(name)} "$@"')

    def stand_in(self, name, does):
        (self.bin / name).write_text(f'''#!/bin/bash
read -r n < {self.folder}/count; n=$((n + 1)); echo $n > {self.folder}/count
[ $n != "$CUT_AT" ] || {sys.executable} {HERE}/power_disk.py {self.root} "$CUT_HOW"
{does}
''')
        (self.bin / name).chmod(0o755)

    def script(self, source, *changes):
        text = (REPO / source).read_text()
        for old, new in changes:
            assert old in text, f'{source}: {old}'
            text = text.replace(old, new)
        script = self.folder / Path(source).name
        script.write_text(text)
        return [text.splitlines()[0].split('/')[-1].split()[-1], str(script)]

    def run(self, command, cut_at=0, how='names', **env):
        """What it said and its exit status, or None in place of that when the power went."""
        (self.folder / 'count').write_text('0\n')
        env = {**os.environ, 'PATH': f'{self.bin}:{os.environ["PATH"]}', 'CUT_AT': str(cut_at), 'CUT_HOW': how, **env}
        done = subprocess.run(command, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=60,
                              start_new_session=True)
        if done.returncode == -9:
            self.disk.back()
            return done.stdout, None
        return done.stdout, done.returncode

    def everywhere(self, name, prepare, command, after, again, **env):
        """Cuts before the first command, the second, and so on until the script comes to its end."""
        global cuts
        for how in ('names', 'nothing'):
            for step in range(1, 200):
                for entry in self.root.iterdir():
                    shutil.rmtree(entry) if entry.is_dir() and not entry.is_symlink() else entry.unlink()
                prepare()
                os.sync()
                said, status = self.run(command, step, how, **env)
                if status is not None:
                    check(f'{name}: runs to its end', status == 0, said)
                    break
                cuts += 1
                where = f'{name}: cut before command {step} ({how})'
                after(where)
                said, status = self.run(command, **env)
                check(f'{where}: the next run ends well', status == 0, said)
                again(where)
            print(f'      {name}: cut at {step - 1} places ({how})')


def content(path):
    try:
        return path.read_text()
    except OSError:
        return None


def relay(lab):
    """The certificate of the relay: one of a renewal with the key of another, and it does not start."""
    folder, renewed = lab.root / 'relay', lab.root / 'renewed'
    hook = lab.script('packaging/gateway/relay-cert-hook', ('/etc/neronet-gateway/relay', str(folder)),
                      ('-g neronet-relay', f'-g {grp.getgrgid(0).gr_name}'))
    lab.stand_in('systemctl', 'exit 1')

    def renew(number):
        renewed.mkdir(exist_ok=True)
        (renewed / 'fullchain.pem').write_text(f'certificate {number}')
        (renewed / 'privkey.pem').write_text(f'key {number}')

    def by_hand():
        folder.mkdir()
        (folder / 'tls.crt').write_text('certificate 1')
        (folder / 'tls.key').write_text('key 1')
        renew(2)

    def by_hook():
        renew(1)
        check('relay: the hook works', lab.run(hook, RENEWED_LINEAGE=str(renewed))[1] == 0)
        renew(2)

    def pair():
        return content(folder / 'tls.crt'), content(folder / 'tls.key')

    pairs = [(f'certificate {n}', f'key {n}') for n in (1, 2)]

    def again(where):
        check(f'{where}: then the new pair', pair() == pairs[1], pair())
        left = sorted(p.name for p in folder.iterdir() if not p.is_symlink() and p.name.startswith('pair.'))
        check(f'{where}: nothing is left over', len(left) == 1, left)

    lab.everywhere('relay certificate, put there by hand', by_hand, hook,
                   lambda where: check(f'{where}: a pair', pair() in pairs, pair()), again, RENEWED_LINEAGE=str(renewed))
    lab.everywhere('relay certificate, renewed', by_hook, hook,
                   lambda where: check(f'{where}: a pair', pair() in pairs, pair()), again, RENEWED_LINEAGE=str(renewed))
    lab.everywhere('relay certificate, the first one', lambda: renew(2), hook,
                   lambda where: check(f'{where}: a whole key or none', content(folder / 'tls.key') in (None, 'key 2')),
                   again, RENEWED_LINEAGE=str(renewed))


def acme(lab):
    """The certificate of the console. lego is played by a script that writes in place, as lego does."""
    state, public = lab.root / 'state', lab.root / 'public'
    loop = lab.script('docker/acme/acme-loop.sh', ('/var/lib/acme', str(state)), ('PUBLIC=/acme', f'PUBLIC={public}'),
                      ('/lego "$@"', 'lego "$@"'))
    files = {f'certificates/a.example.{kind}': kind for kind in ('crt', 'key', 'json')} | {'accounts/a.key': 'key'}

    def made(kind, number):
        return f'{{"number": {number}}}\n' if kind == 'json' else f'-----BEGIN {number}-----\n{kind}\n-----END {number}-----\n'

    def lego(number):
        # Fails on a file it cannot read, before it asks anybody: seen with lego 5.5.2 for each of these.
        read = '\n'.join(f'[ ! -e {state}/{file} ] || [ -s {state}/{file} ] || exit 1' for file in files)
        write = '\n'.join(f"printf '%s' '{made(kind, number)}' > {state}/{file}; cat /dev/null" for file, kind in files.items())
        lab.stand_in('lego', f'{read}\n{shutil.which("mkdir")} -p {state}/certificates {state}/accounts\n{write}')

    def prepare():
        lego(1)
        said, status = lab.run(loop + ['once'], **env)
        check('acme: publishes', status == 0, said)
        lego(2)

    def served():
        return content(public / 'live/current/fullchain.pem'), content(public / 'live/current/privkey.pem')

    pairs = [(made('crt', n), made('key', n)) for n in (1, 2)]
    env = {'NERONET_PUBLIC_DOMAIN': 'a.example', 'NERONET_ACME_AGREE_TOS': 'true'}
    lab.everywhere('certificate of the console', prepare, loop + ['once'],
                   lambda where: check(f'{where}: a pair', served() in pairs, served()),
                   lambda where: check(f'{where}: then the new pair', served() == pairs[1], served()), **env)
    # Left by an earlier version, or by a disk that loses more than it should.
    for file in files:
        prepare()
        (state / file).write_text('')
        said, status = lab.run(loop + ['once'], **env)
        check(f'acme: goes on from an empty {file}', status == 0 and served() == pairs[1], said)
    # Started with a clock that is years behind: the new directory has the oldest name.
    prepare()
    for year in (2091, 2092, 2093):
        (public / f'live/{year}0101T000000Z').mkdir()
    said, status = lab.run(loop + ['once'], **env)
    check('acme: keeps what it has just published', status == 0 and served() == pairs[1], said)
    # A step that fails is a pass that failed.
    prepare()
    lab.stand_in('cp', 'exit 1')
    check('acme: says that it could not publish', lab.run(loop + ['once'], **env)[1] == 1 and served() == pairs[0])
    lab.stand_in('cp', f'exec {shutil.which("cp")} "$@"')


def swap(lab):
    """Port 443 between two services: after any cut, one of them takes it when the server starts."""
    listener = socket.create_server(('127.0.0.1', 0))
    threading.Thread(target=lambda: [listener.accept()[0].close() for _ in iter(int, 1)], daemon=True).start()
    other, enabled, router = lab.root / 'other-on-443', lab.root / 'router-at-boot', lab.root / 'router.conf'
    runs = lab.folder / 'router-runs'
    lab.stand_in('nginx', 'exit 0')
    # On 443 the router asks for the name, the other service does not.
    lab.stand_in('openssl', f'''[ "$1" = s_client ] || {{ read -r _ _ name; echo "f=$name"; exit; }}
name=OTHER; case "$3 $5" in *:1\\ *) name=GATEWAY ;; *:{listener.getsockname()[1]}\\ gateway.example) [ ! -e {runs} ] || name=GATEWAY ;; esac
echo "Cipher is $name"''')
    conf = lab.folder / 'swap.conf'
    conf.write_text(f'''NERONET_SNI=gateway.example OTHER_SNI=other.example
OTHER_BACKEND=127.0.0.1:2 NERONET_BACKEND=127.0.0.1:1 PUBLIC_ADDR=127.0.0.1 PUBLIC_PORT={listener.getsockname()[1]}
ROUTER_CONF={router} STATE_FILE={lab.folder}/state PROBE_DEADLINE=2
RELEASE_CMD="rm {other}; sync" RESTORE_CMD="echo on > {other}; sync"
ROUTER_START_CMD="touch {runs}; cat {runs}" ROUTER_KEEP_CMD="echo on > {enabled}" ROUTER_STOP_CMD="rm -f {runs} {enabled}"
''')
    command = lab.script('packaging/gateway/sbin/neronet-443-swap') + ['--conf', str(conf)]

    def prepare():
        runs.unlink(missing_ok=True)
        other.write_text('on')

    def boots(where):
        runs.unlink(missing_ok=True)
        routed = enabled.exists() and bool(content(router))
        check(f'{where}: somebody takes 443', other.exists() or routed)
        # Back to where the operator began, whatever is there.
        said, status = lab.run(command + ['rollback'])
        check(f'{where}: goes back', status == 0 and other.exists() and not enabled.exists(), said)

    lab.everywhere('port 443', prepare, command + ['apply', '--yes'], boots, lambda where: None)
    check('port 443: the router is there after the swap', enabled.exists() and not other.exists())

    # A later apply that fails, on a port that is shared already. The router starts with nothing but the file of before.
    pid, first = lab.folder / 'router.pid', 'the router of before\n'
    plain = conf.read_text()
    conf.write_text(plain + f'ROUTER_PID={pid} RELEASE_CMD=true\n'
                    f'ROUTER_START_CMD="rm -f {runs}; grep -q before {router} && touch {runs}"\n')

    def shared():
        router.write_text(first)
        enabled.write_text('on')
        runs.write_text('')
        other.unlink(missing_ok=True)

    def still(where):
        check(f'{where}: the router takes 443', enabled.exists() and bool(content(router)) and not other.exists())
        shared()

    pid.write_text(str(os.getpid()))
    fails = ['bash', '-c', '"$@"; [ $? = 2 ]', 'fails'] + command + ['apply', '--yes']
    lab.everywhere('port 443, shared already', shared, fails, still,
                   lambda where: check(f'{where}: then the file of before', content(router) == first and runs.exists()))
    check('port 443: a failed apply leaves the router of before', content(router) == first and enabled.exists() and not other.exists())
    pid.unlink()
    conf.write_text(plain)
    prepare()
    lab.run(command + ['apply', '--yes'])
    conf.write_text(conf.read_text() + f'ROUTER_KEEP_CMD=false\n')
    enabled.unlink()
    prepare()
    said, status = lab.run(command + ['apply', '--yes'])
    check('port 443: is not touched when the router cannot be kept', status == 1 and other.exists(), said)
    listener.close()


def installer(lab):
    install, unit = lab.root / 'inst', lab.root / 'units'
    source = lab.folder / 'source'
    for context in ('console/backend/Dockerfile', 'console/frontend/Dockerfile', 'docker/backup/Dockerfile',
                    'docker/Dockerfile.node', 'docker-compose.yml', 'certs/server.crt', 'certs/server.key'):
        (source / context).parent.mkdir(parents=True, exist_ok=True)
        (source / context).touch()
    (source / 'scripts').mkdir()
    command = lab.script('scripts/install.sh', ('/etc/systemd/system', str(unit)))
    shutil.move(command[1], source / 'scripts/install.sh')
    command[1] = str(source / 'scripts/install.sh')
    active, engine = lab.folder / 'active', lab.folder / 'engine'
    lab.stand_in('podman', f'''echo "$*" >> {engine}
case "$*" in *" ps") printf '(healthy)\\n%.0s' 1 2 3 4 ;; esac''')
    # As systemd does with a unit that stays active after its command.
    lab.stand_in('systemctl', f'''run() {{ eval "$(sed -n "s/^$1=//p" {unit}/neronet.service)"; }}
case "$1" in
  start) [ -e {active} ] || run ExecStart; touch {active} ;;
  reload-or-restart) if [ -e {active} ]; then run ExecReload; else run ExecStart; fi; touch {active} ;;
esac''')
    env = {'NERONET_INSTALL_DIR': str(install), 'NERONET_DATA_DIR': str(lab.root / 'data')}
    names = ['POSTGRES_PASSWORD', *(f'SOVEREIGN_{n}' for n in (
        'JWT_SECRET', 'REFRESH_SECRET', 'AUDIT_HMAC_SECRET', 'SHRED_KEK_SECRET', 'ADMIN_PASS', 'REGISTRATION_TOKEN'))]
    kept = []

    def whole():
        lines = dict(line.split('=', 1) for line in (content(install / '.env') or '').splitlines())
        return all(lines.get(name) for name in names)

    def prepare():
        unit.mkdir(exist_ok=True)
        active.unlink(missing_ok=True)

    def after(where):
        active.unlink(missing_ok=True)
        check(f'{where}: a whole .env or none', whole() or not (install / '.env').exists())
        kept[:] = [content(install / '.env')]

    def again(where):
        check(f'{where}: the secrets stay', whole() and kept[0] in (None, content(install / '.env')))

    lab.everywhere('installer', prepare, command, after, again, **env)

    # What earlier versions left behind.
    (install / '.env').write_text('')
    said, status = lab.run(command, **env)
    check('installer: writes an empty .env anew and says so', status == 0 and whole() and 'is empty' in said, said)
    good = content(install / '.env')
    (install / '.env').write_text(good.split('SOVEREIGN_ADMIN_PASS')[0])
    said, status = lab.run(command, **env)
    check('installer: does not start with half an .env', status != 0 and 'SOVEREIGN_ADMIN_PASS' in said, said)
    check('installer: nor changes it', good.startswith(content(install / '.env')))
    (install / '.env').write_text(good)
    engine.unlink()
    said, status = lab.run(command, **env)
    done = (content(engine) or '').splitlines()
    check('installer: a second run starts the new version', status == 0 and any(' build' in line for line in done)
          and any(' up -d' in line for line in done), done)


def main():
    if os.geteuid() != 0:
        sys.exit('run as root: a disk is mounted')
    for part in (relay, acme, swap, installer):
        with tempfile.TemporaryDirectory(prefix='power-', dir=os.environ.get('NERONET_TEST_DIR')) as folder:
            lab = Lab(Path(folder))
            try:
                part(lab)
            finally:
                lab.disk.remove()
    print(f'{"FAILED" if failures else "ok"}: {cuts} power cuts, {failures} failures')
    sys.exit(1 if failures else 0)


if __name__ == '__main__':
    main()

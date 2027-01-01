#!/usr/bin/env python3
"""A page of a home opened with a link, by a browser on the Internet that belongs to nobody (ADR 0092).

The home, the authority and the browser of scripts/dev/test-door.py. The door answers in the home. A server on the Internet
is the entrance: a node, and beside it neronet-entrance under another account, on port 443. What passes between the two is
written down here, which is all that the program on the Internet ever sees of a visitor.

  nothing    without a link the entrance says nothing at all, also when everyone may open the page
  link       it opens the page, leaves the address bar at once, and the program is told of no device
  again      the door is started again, and the browser is still in
  socket     a WebSocket goes through
  apart      another browser without the link gets a page of the door, and the program does not hear of it
  unread     nothing of a page, of the link or of its cookie is in what the entrance passed on
  taken back a link taken back ends an open WebSocket within TAKEN_LIMIT seconds, and the entrance says nothing again

Run as root on a disposable machine, with an empty database:

  DATABASE_URL=postgresql://... VALKEY_URL=redis://... \\
    scripts/dev/test-link.py --node ./sovereign-node --neronet ./neronet --door ./neronet-door \\
      --entrance ./neronet-entrance --pebble ~/go/bin

Needs what test-door.py needs.
"""
import argparse
import base64
import hashlib
import importlib.util
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time

spec = importlib.util.spec_from_file_location('door', Path(__file__).with_name('test-door.py'))
door = importlib.util.module_from_spec(spec)
spec.loader.exec_module(door)
whole, joint, check, until, inside = door.whole, door.joint, door.check, door.until, door.inside

ENTRANCE, VISITOR = '10.77.0.92', '10.77.0.93'
# The map comes within seconds, and the door looks at its files every five.
TAKEN_LIMIT = 15

# Stands between the entrance and its node, and writes down what goes either way.
TAP = '''
import socket, sys, threading
mine, node, book = sys.argv[1:]
book = open(book, 'ab', buffering=0)
def pour(a, b):
    try:
        while data := a.recv(65536):
            book.write(data)
            b.sendall(data)
        b.shutdown(socket.SHUT_WR)
    except OSError:
        for s in (a, b):
            s.close()
s = socket.socket(socket.AF_UNIX)
s.bind(mine)
s.listen(64)
while True:
    a, _ = s.accept()
    b = socket.socket(socket.AF_UNIX)
    try:
        b.connect(node)
    except OSError:
        a.close()
        continue
    for pair in ((a, b), (b, a)):
        threading.Thread(target=pour, args=pair, daemon=True).start()
'''


class Lab(door.Lab):
    def network_up(self):
        super().network_up()
        for place, address in (('entrance', ENTRANCE), ('visitor', VISITOR)):
            self.place(place)
            self.attach(place, 'eth0', f'{address}/24')

    def as_nobody(self, place, *args, may='-all'):
        user = door.DOOR_USER
        ambient = [] if may == '-all' else ['--ambient-caps', may]
        return inside(place, 'setpriv', '--reuid', user.pw_uid, '--regid', user.pw_gid, '--clear-groups', '--no-new-privs',
                      '--inh-caps', may, *ambient, '--bounding-set', may, *args)

    def door_up(self, shared):
        self.start('door', self.as_nobody('node1', self.options.door, '-socket', shared / 'door.sock', '-services',
                                          shared / 'pages.json', '-node-uid', 0, '-certificates', self.work / 'door-own'))

    def certificate_up(self, password):
        now = self.api('POST', '/services/door/certificate', {'desec_token': door.desec_standin.STRONG, 'agreed': True, **password})
        cname, caa = now['records']
        self.desec.tell('set-cname', host=f"{cname['name']}.", target=f"{cname['value']}.")
        self.desec.tell('add-caa', host=f"{caa['name']}.", policies=[{'tag': 'issue', 'value': caa['value']}])
        until(lambda: self.certificate()['door_asked'], 60)
        self.api('POST', '/services/door/certificate/check', {})
        if until(lambda: self.certificate()['in_use'], 90) is None:
            raise RuntimeError(f'the door has no certificate: {self.certificate()}')

    def entrance_up(self):
        at = self.work / 'entrance'
        at.mkdir()
        os.chown(at, 0, door.DOOR_USER.pw_gid)
        at.chmod(0o2770)
        node = self.join('entrance', SOVEREIGN_ENTRANCE_SOCKET=str(at / 'node.sock'), SOVEREIGN_ENTRANCE_GROUP=str(door.DOOR_USER.pw_gid))
        self.seen, self.entrance_socket = at / 'seen', at / 'node.sock'
        self.start('tap', self.as_nobody('entrance', sys.executable, '-c', TAP, at / 'tap.sock', at / 'node.sock', self.seen))
        self.start('entrance', self.as_nobody('entrance', self.options.entrance, '-node', at / 'tap.sock',
                                              may='-all,+net_bind_service'))
        # The public DNS, as the visitor finds it: the name of the page leads to the entrance.
        self.start('public-dns', inside('visitor', sys.executable, '-c', whole.PUBLIC_DNS, '127.0.0.1', ENTRANCE))
        return node['id']

    def curl(self, *args):
        """A browser without the link: the status, and what it was shown."""
        got = subprocess.run(
            inside('visitor', 'curl', '-s', '--noproxy', '*', '-m', 8, '--cacert', self.work / 'ca.pem', '--resolve',
                   f'{door.PHOTOS}:443:{ENTRANCE}', '-w', '\n%{http_code}', *args), capture_output=True, text=True).stdout
        text, _, status = got.rpartition('\n')
        return status, text


def main(lab):
    lab.network_up()
    lab.authority()
    lab.control_plane_up()
    lab.api('PUT', '/organizations/org-default', {'search_domain': door.ENDING})
    shared = lab.door_dir()
    node = lab.join('node1', **lab.consent(), SOVEREIGN_PUBLIC_ENDPOINT=f'10.77.0.11:{whole.GATEWAY_PORT}',
                    SOVEREIGN_DOOR_SOCKET=str(shared / 'door.sock'), SOVEREIGN_DOOR_SERVICES=str(shared / 'pages.json'),
                    SOVEREIGN_LAN_OWN=door.COMPUTER, SOVEREIGN_LAN_OWN_PROGRAMS=f'127.0.0.1:{door.PHOTOS_PORT}')['id']
    lab.program('node1', 'photos', door.PHOTOS_PORT)
    password = {'current_password': lab.secrets['SOVEREIGN_ADMIN_PASS']}
    lab.api('PUT', '/services/door', {'node_id': node, **password})
    photos = lab.api('POST', '/services', {
        'node_id': node, 'name': 'Photos', 'kind': 'web', 'port': door.PHOTOS_PORT, 'page': True,
        'access': [{'subject': 'everyone', 'minutes': None}]})['service']['id']
    if until((shared / 'pages.json').exists, 30) is None:
        raise RuntimeError('the node wrote no list of pages')
    lab.door_up(shared)
    lab.certificate_up(password)
    if until(lambda: lab.page(photos).get('state') == 'answers', 90) is None:
        raise RuntimeError(f'the page does not answer: {lab.page(photos)}')

    entrance = lab.entrance_up()
    own = {'password': lab.secrets['SOVEREIGN_ADMIN_PASS']}
    if until(lambda: any(n['node_id'] == entrance for n in lab.api('GET', '/links')['can_be_entrance']), 30) is None:
        raise RuntimeError(f"the console does not know the entrance: {lab.api('GET', '/links')}")
    now = lab.api('PUT', '/links/entrance', {'node_id': entrance, **own})
    check('a device takes visitors', now['entrance']['node_id'] == entrance and now['can_make'], now)
    page = f'https://{door.PHOTOS}/'
    # Long enough for the map to have come.
    time.sleep(5)
    check('without any link the entrance says nothing', lab.curl(page)[0] == '000' and not lab.entrance_socket.exists())

    raw = secrets.token_bytes(32)
    secret = base64.urlsafe_b64encode(raw).decode().rstrip('=')
    link = lab.api('POST', '/links', {'service_id': photos, 'secret_sha256': hashlib.sha256(raw).hexdigest(), 'minutes': 60, **own})['link']
    got = []
    until(lambda: got.clear() or got.extend(lab.curl(page)) or got[0] == '403', 40)
    check('with a link in the world, a browser without it is told so', got[0] == '403', got)
    check('and is not told what is there', 'photos' not in got[1].lower(), got[1])
    check('another name gets nothing', lab.curl('--resolve', f'{door.NOTES}:443:{ENTRANCE}', f'https://{door.NOTES}/')[0] == '000')
    for what, way in (('another method', ('-X', 'POST')), ('a cookie made up', ('-H', f"Cookie: __Host-neronet-link={link['id']}.a.b"))):
        check(f'{what} does not help', lab.curl(*way, page)[0] == '403')

    browser = lab.browser = door.Browser(lab, 'visitor')
    got = browser.open('wrong', f'{page}.neronet/link#{secrets.token_urlsafe(32)}')
    time.sleep(2)
    check('a wrong link leads nowhere', browser.open('wrong', page)['status'] == 403)
    browser.open('photos', f'{page}.neronet/link#{secret}')
    until(lambda: browser.run('photos', 'return document.title') == 'photos', 20)
    got = browser.run('photos', 'return [document.body.innerText, location.href]')
    check('the link opens the page, and is gone from the address', got == ['hello from photos', page], got)
    who = browser.run('photos', "return (await fetch('/who')).json()")
    check('the program is told of nobody, and sees no cookie of the door',
          who['from'] == '192.0.2.1' and 'neronet' not in who['cookies'], who)
    check('nor does the page itself', 'neronet' not in browser.run('photos', 'return document.cookie'))
    before = who['changes']
    lab.curl('-X', 'POST', f'{page}change')
    check('the program did not hear of the others', browser.run('photos', "return (await (await fetch('/who')).json()).changes") == before == 0)

    lab.stop('door')
    lab.door_up(shared)
    until(lambda: browser.open('photos', page)['status'] == 200, 30)
    got = browser.open('photos', page)
    check('the browser is still in after the door started again', got['status'] == 200 and got['text'] == 'hello from photos', got)
    got = browser.run('photos', door.SOCKET % door.PHOTOS)
    check('a WebSocket goes through', got == 'you said hi', got)
    check('the console learns of the last use', until(
        lambda: lab.api('GET', '/links')['links'][0]['last_used_at'], 90) is not None, lab.api('GET', '/links')['links'])

    seen = lab.seen.read_bytes()
    check('control: what the entrance passed on is written down', door.PHOTOS.encode() in seen and len(seen) > 10000, len(seen))
    readable = [w for w in (secret, '__Host-neronet-link', 'hello from', 'you said', 'GET / HTTP', 'text/html') if w.encode() in seen]
    check('and it could read nothing of it', not readable, readable)

    start = time.time()
    lab.api('DELETE', f"/links/{link['id']}")
    until(lambda: browser.run('photos', 'return window.ended'), TAKEN_LIMIT + 3)
    ended = browser.run('photos', 'return window.ended')
    took = ended / 1000 - start if isinstance(ended, (int, float)) and ended else None
    check('a link taken back ends the open WebSocket', took is not None and took <= TAKEN_LIMIT,
          'still open' if took is None else f'after {round(took, 1)} s')
    check('the page is closed to the browser that had it', browser.open('photos', page)['status'] != 200)
    check('and the entrance says nothing again', until(
        lambda: lab.curl(page)[0] == '000' and not lab.entrance_socket.exists(), 15) is not None)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for name in ('--node', '--neronet', '--door', '--entrance', '--pebble'):
        parser.add_argument(name, type=Path, required=True)
    options = parser.parse_args()
    for name, path in vars(options).items():
        setattr(options, name, path.resolve())
    door.run(Lab, options, main, 'visitor', '127.0.0.1')

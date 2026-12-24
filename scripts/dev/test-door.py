#!/usr/bin/env python3
"""The pages of a home over https, opened by a real browser on a phone with a store app (ADR 0064).

One home of scripts/dev/test-whole-networks.py: a router, the node with the door beside it, and a NAS. The phone holds a
WireGuard profile and asks the resolver of the mesh. Its browser trusts one authority made for this test and overlooks
nothing. The door runs as another user than the node, who shares only the directory between them.

  plain      before a device is chosen the page has no https
  page       the browser opens it by its name, without a warning, and its program learns which device calls
  socket     a WebSocket goes through
  key        a page whose program speaks https itself stays closed until its key is accepted
  apart      a page can neither change its neighbour, nor listen to it, nor give it a cookie
  not that   a device that is not on the list has no such name, and the page does not answer at the port of its program
  cut-off    an access taken away ends an open WebSocket within CUT_LIMIT seconds

Run as root on a disposable machine, with an empty database:

  DATABASE_URL=postgresql://... VALKEY_URL=redis://... \\
    scripts/dev/test-door.py --node ./sovereign-node --neronet ./neronet --door ./neronet-door

Needs what test-whole-networks.py needs, openssl, certutil (libnss3-tools) and playwright for node with its Chromium.
"""
import argparse
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('whole', HERE / 'test-whole-networks.py')
whole = importlib.util.module_from_spec(spec)
spec.loader.exec_module(whole)
joint, check, until, inside = whole.joint, whole.check, whole.until, whole.inside
whole.HOMES = [1]

ENDING = 'casa.example.com'
PHOTOS, NOTES = f'photos.{ENDING}', f'notes.{ENDING}'
PHOTOS_PORT, NOTES_PORT = 2342, 8443
# The computer around the node, if this one were in a container.
COMPUTER = '192.168.1.9'
DOOR_USER = pwd.getpwnam('nobody')

# A page that remembers how often it was changed, says who called, and answers on a WebSocket.
PROGRAM = '''
const [port, name, key, cert] = process.argv.slice(1);
const fs = require('node:fs');
const { WebSocketServer } = require('ws');
let changes = 0;
const answer = (q, r) => {
  if (q.method === 'POST') changes++;
  r.setHeader('Set-Cookie', `${name}=1; Domain=casa.example.com; Path=/`);
  r.setHeader('Content-Type', 'text/html');
  const said = { name, changes, from: q.headers['x-forwarded-for'], proto: q.headers['x-forwarded-proto'],
    cookies: q.headers.cookie || '' };
  r.end(q.url === '/' ? `<title>${name}</title><body>hello from ${name}` : JSON.stringify(said));
};
const server = key ? require('node:https').createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, answer)
  : require('node:http').createServer(answer);
new WebSocketServer({ server }).on('connection', (c) => c.on('message', (m) => c.send(`you said ${m}`)));
server.listen(Number(port));
'''

# Opens a WebSocket and says how it went. `kept` stays open in the page.
SOCKET = '''return await new Promise((done) => {
  const s = window.kept = new WebSocket('wss://%s/ws');
  window.ended = 0;
  s.onopen = () => s.send('hi');
  s.onmessage = (m) => done(m.data);
  s.onclose = () => { window.ended = Date.now(); done('closed'); };
});'''


class Browser:
    def __init__(self, lab, place):
        clean = {k: v for k, v in os.environ.items() if not k.lower().endswith('_proxy')}
        # Its HOME is the one of the phone, where nobody installed a browser.
        clean.setdefault('PLAYWRIGHT_BROWSERS_PATH', str(Path.home() / '.cache/ms-playwright'))
        self.process = subprocess.Popen(inside(place, 'node', HERE / 'door-browser.mjs'), text=True,
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, env={**clean, 'HOME': str(lab.work)})

    def do(self, command, **values):
        self.process.stdin.write(json.dumps({'do': command, **values}) + '\n')
        self.process.stdin.flush()
        line = self.process.stdout.readline()
        if not line:
            raise RuntimeError(f'the browser died at {command}')
        return json.loads(line)

    def open(self, page, url):
        got = self.do('open', page=page, url=url)
        return got.get('value') or {'status': 0, 'text': got['error']}

    def run(self, page, code):
        got = self.do('run', page=page, code=code)
        return got['value'] if 'value' in got else got['error']

    def close(self):
        # One that died takes no last line, and the network has to be taken down all the same.
        with contextlib.suppress(BrokenPipeError):
            self.process.stdin.close()
        self.process.wait(15)


class Lab(whole.Lab):
    def certificates(self):
        """An authority the phone trusts, its certificate for every name, and one the notes made for themselves."""
        def openssl(*args):
            subprocess.run(['openssl', *map(str, args)], check=True, capture_output=True, cwd=self.work)
        key = ('-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', 30)
        openssl('req', '-x509', *key, '-keyout', 'ca.key', '-out', 'ca.pem', '-subj', '/CN=Authority of the test')
        openssl('req', '-x509', *key, '-keyout', 'notes.key', '-out', 'notes.pem', '-subj', '/CN=notes')
        openssl('req', '-x509', *key, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-keyout', 'door.key', '-out', 'door.pem',
                '-subj', f'/CN=*.{ENDING}', '-addext', f'subjectAltName=DNS:*.{ENDING}',
                '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth')
        store = self.work / '.pki/nssdb'
        store.mkdir(parents=True)
        for args in (['-N', '--empty-password'], ['-A', '-t', 'C,,', '-n', 'test', '-i', self.work / 'ca.pem']):
            subprocess.run(['certutil', '-d', f'sql:{store}', *map(str, args)], check=True, capture_output=True)

    def door_dir(self):
        """What the node and the door share: the list of pages, which the node writes, and the socket of the door."""
        shared = self.work / 'door'
        shared.mkdir()
        os.chown(shared, 0, DOOR_USER.pw_gid)
        shared.chmod(0o2770)
        self.work.chmod(0o711)
        for name in ('door.key', 'door.pem'):
            os.chown(self.work / name, DOOR_USER.pw_uid, DOOR_USER.pw_gid)
        return shared

    def program(self, place, name, port, *files):
        self.start(name, inside(place, 'node', '-e', PROGRAM, port, name, *files), cwd=joint.ROOT / 'console/backend')

    def page(self, service):
        return next(s for s in self.api('GET', '/services')['services'] if s['id'] == service).get('page') or {}


def main(lab):
    lab.network_up()
    lab.control_plane_up()
    organization = next(o for o in lab.api('GET', '/organizations')['organizations'] if o['id'] == 'org-default')
    lab.api('PUT', f"/organizations/{organization['id']}", {'search_domain': ENDING})
    lab.certificates()
    shared = lab.door_dir()
    lab.node = {1: lab.join('node1', **lab.consent(), SOVEREIGN_PUBLIC_ENDPOINT=f'10.77.0.11:{whole.GATEWAY_PORT}',
                            SOVEREIGN_DOOR_SOCKET=str(shared / 'door.sock'), SOVEREIGN_DOOR_SERVICES=str(shared / 'pages.json'),
                            SOVEREIGN_LAN_OWN=COMPUTER, SOVEREIGN_LAN_OWN_PROGRAMS=f'127.0.0.1:{PHOTOS_PORT}')}
    lab.program('node1', 'photos', PHOTOS_PORT)
    lab.program('nas1', 'notes', NOTES_PORT, lab.work / 'notes.key', lab.work / 'notes.pem')
    lab.phone_up()
    node, phone = lab.node[1]['id'], {'subject': 'device', 'id': lab.phone, 'minutes': None}
    if until(lambda: whole.look_up_quiet(lab, 'phone', 'nowhere.invalid') is not False, 60) is None:
        raise RuntimeError('the phone does not reach its gateway')

    photos = lab.api('POST', '/services', {
        'node_id': node, 'name': 'Photos', 'kind': 'web', 'port': PHOTOS_PORT, 'access': [phone]})['service']['id']
    browser = lab.browser = Browser(lab, 'phone')
    until(lambda: whole.look_up_quiet(lab, 'phone', PHOTOS), 60)
    got = browser.open('photos', f'https://{PHOTOS}/')
    check('without a door the page has no https', got['status'] == 0, got['text'])

    password = {'current_password': lab.secrets['SOVEREIGN_ADMIN_PASS']}
    door = lab.api('PUT', '/services/door', {'node_id': node, **password})
    check('the node offers its door', door['ready'] and door['ending_public'], door)
    lab.api('PUT', f'/services/{photos}', {'page': True})
    if until((shared / 'pages.json').exists, 30) is None:
        raise RuntimeError('the node wrote no list of pages')
    lab.start('door', inside('node1', 'setpriv', '--reuid', DOOR_USER.pw_uid, '--regid', DOOR_USER.pw_gid, '--clear-groups',
                             '--no-new-privs', '--inh-caps=-all', '--bounding-set=-all', lab.options.door,
                             '-socket', shared / 'door.sock', '-services', shared / 'pages.json', '-node-uid', 0,
                             '-certificate', lab.work / 'door.pem', '-key', lab.work / 'door.key'))
    got = {}
    waited = until(lambda: got.update(browser.open('photos', f'https://{PHOTOS}/')) or got['status'] == 200, 60)
    check('the browser opens the page by its name, without a warning',
          waited is not None and got['text'] == 'hello from photos' and got.get('issuer') == 'Authority of the test', got)
    check('and calls it safe', browser.run('photos', 'return isSecureContext') is True)
    who = browser.run('photos', "return (await fetch('/who')).json()")
    check('its program learns which device calls', who['from'] == lab.phone_address and who['proto'] == 'https', who)
    got = browser.run('photos', SOCKET % PHOTOS)
    check('a WebSocket goes through', got == 'you said hi', got)
    got = browser.run('photos', "return (await (await fetch('/change', { method: 'POST' })).json()).changes")
    check('a page changes itself', got == 1, got)
    check('the door says that the page answers', until(lambda: lab.page(photos).get('state') == 'answers', 90) is not None,
          lab.page(photos))

    notes = lab.api('POST', '/services', {
        'node_id': node, 'name': 'Notes', 'kind': 'web_secure', 'lan_host': whole.NAS, 'lan_port': NOTES_PORT, 'page': True,
        'access': [phone]})['service']['id']
    check('the door sees the key of a program with https', until(lambda: lab.page(notes).get('seen_key'), 90) is not None,
          lab.page(notes))
    got = browser.open('notes', f'https://{NOTES}/')
    check('whose page stays closed', got['status'] == 502, got)
    made = subprocess.run('openssl x509 -in notes.pem -noout -pubkey | openssl pkey -pubin -outform DER | sha256sum',
                          shell=True, cwd=lab.work, capture_output=True, text=True).stdout.split()[0]
    check('the key is the one of the program', lab.page(notes)['seen_key'] == made)
    lab.api('PUT', f'/services/{notes}/page-keys', {'keys': [made], **password})
    waited = until(lambda: got.update(browser.open('notes', f'https://{NOTES}/')) or got['status'] == 200, 60)
    check('until an administrator accepts it', waited is not None and got['text'] == 'hello from notes', got)

    closed = lab.api('POST', '/services', {
        'node_id': node, 'name': 'Console', 'kind': 'web', 'lan_host': COMPUTER, 'lan_port': 80, 'page': True,
        'access': [phone]})['service']['id']
    check('the computer around the node has no page', until(lambda: lab.page(closed).get('state') == 'refused', 90) is not None,
          lab.page(closed))

    hidden = lab.api('POST', '/services', {
        'node_id': node, 'name': 'Hidden', 'kind': 'web', 'port': 9200, 'page': True, 'access': [phone]})['service']['id']
    check('nor has a program of the node that nobody named', until(lambda: lab.page(hidden).get('state') == 'refused', 90) is not None,
          lab.page(hidden))

    got = browser.run('notes', f"return (await fetch('https://{PHOTOS}/change', {{ method: 'POST', mode: 'no-cors', "
                               "credentials: 'include' })).type")
    changes = browser.run('photos', "return (await (await fetch('/who')).json()).changes")
    check('a page cannot change its neighbour', changes == 1, f'{got}, {changes} changes')
    got = browser.run('notes', SOCKET % PHOTOS)
    check('nor open a WebSocket to it', got == 'closed', got)
    cookies = browser.run('notes', "return (await (await fetch('/who')).json()).cookies")
    check('nor give it a cookie', cookies == 'notes=1', cookies)

    laptop = lab.join('laptop', dataplane='tun')
    if until(lambda: whole.joint_overlay(lab, 'laptop'), 30) is None:
        raise RuntimeError('the laptop has no address in the mesh')
    at = whole.look_up_quiet(lab, 'phone', PHOTOS)
    reach = lambda place, port, scheme='https': subprocess.run(
        inside(place, 'curl', '-s', '--noproxy', '*', '-m', 4, '-o', '/dev/null', '-w', '%{http_code}', '--cacert',
               lab.work / 'ca.pem', '--resolve', f'{PHOTOS}:{port}:{at}', f'{scheme}://{PHOTOS}:{port}/'),
        capture_output=True, text=True).stdout
    check('control: another program opens it the same way', reach('phone', 443) == '200')
    check('a device that is not on the list does not get in', reach('laptop', 443) == '000')
    check('the page answers at 443 and nowhere else', reach('phone', PHOTOS_PORT, 'http') == '000')
    lab.api('POST', f'/services/{photos}/access', {'subject': 'device', 'id': laptop['id'], 'minutes': None})
    check('once on the list it does', until(lambda: reach('laptop', 443) == '200', 30) is not None)

    browser.run('photos', SOCKET % PHOTOS)
    service = next(s for s in lab.api('GET', '/services')['services'] if s['id'] == photos)
    grant = next(a for a in service['access'] if a['node_id'] == lab.phone)
    start = time.time()
    lab.api('DELETE', f"/services/{photos}/access/{grant['id']}")
    until(lambda: browser.run('photos', 'return window.ended'), joint.CUT_LIMIT + 3)
    ended = browser.run('photos', 'return window.ended')
    took = ended / 1000 - start if isinstance(ended, (int, float)) and ended else None
    check('an access taken away ends the open WebSocket', took is not None and took <= joint.CUT_LIMIT,
          'still open' if took is None else f'after {round(took, 1)} s')
    check('and the other device keeps its own', reach('laptop', 443) == '200')
    got = browser.open('notes', f'https://{NOTES}/')
    check('and the other page stays open', got['status'] == 200, got)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for name in ('--node', '--neronet', '--door'):
        parser.add_argument(name, type=Path, required=True)
    options = parser.parse_args()
    options.node, options.neronet, options.door = (p.resolve() for p in (options.node, options.neronet, options.door))
    if os.geteuid() != 0:
        sys.exit('run as root: network namespaces and interfaces are made')
    # What `ip netns exec` puts in place of /etc/resolv.conf: the browser asks the mesh, as on a phone.
    names = Path('/etc/netns') / joint.netns('phone')
    names.mkdir(parents=True)
    (names / 'resolv.conf').write_text(f'nameserver {whole.MESH_DNS}\n')
    with tempfile.TemporaryDirectory(prefix='door-') as folder:
        lab = Lab(options, Path(folder))
        lab.browser = None
        try:
            main(lab)
        except Exception as error:  # noqa: BLE001 - whatever stopped the run is a failure of it
            check('the run came to its end', False, f'{type(error).__name__}: {error}')
        finally:
            if lab.browser:
                lab.browser.close()
            for name in list(lab.processes):
                lab.stop(name)
            if joint.failures:
                for log in sorted(lab.work.glob('*.log')):
                    print(f'--- {log.name}\n' + '\n'.join(log.read_text(errors='replace').splitlines()[-25:]))
            lab.network_down()
            shutil.rmtree(names)
    if joint.failures:
        sys.exit(f"{len(joint.failures)} failed: {'; '.join(joint.failures)}")
    print('all passed')

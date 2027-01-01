#!/usr/bin/env python3
"""Survival mode whole (ADR 0097): the server, the judge and the stand-in as they are, with four real devices, in real time.

Builds a small network on this machine: the control plane, four devices in network namespaces, each with `sovereign-node
-dataplane tun`, a `neronet-standin`, and the Worker of `judge/` in workerd, all over https. Only Telegram is make-believe:
it keeps what the judge writes and presses the buttons. Nothing waits less than it would in earnest, so a run takes more than
an hour.

  ready      the server is switched on with the two others and every line of `neronet-standin -check` is ok
  nobody     the server loses its power, the question comes, nobody answers, and the stand-in takes over. Two devices that
             both got another address find each other again
  blocks     a code opens the page, a device that is blocked there loses the network, and the server, back again, has it
             blocked, lets nobody be added before it knows, gets command back and can unblock it
  twice      a survival that was ended while the server was away, and another one before it came back: it reads both lists
  line       only the line between the server and the stand-in is cut: the server stays in command and nobody is asked
  drill      the test that the page offers, with the server running: the stand-in takes over, a device is blocked there, and
             the server has it blocked once the drill is over
  emptied    the judge lost everything, its key too, while a list was not read: what the console says, and the way out of
             it, until the next survival works again
  copy       the same, but the server is loaded from a copy of before the way out: nothing opens. Then the judge loses
             everything once more, and the next survival counts from a low number

Run as root on a disposable machine, with an empty database:

  DATABASE_URL=postgresql://... VALKEY_URL=redis://... \\
    scripts/dev/test-survival.py --node ./sovereign-node --standin ./neronet-standin

Needs node, openssl, iproute2, nftables, util-linux, psql and pg_dump, console/backend and judge with their dependencies installed.
"""
import argparse
import base64
import hashlib
import hmac
import html
import http.client
import http.server
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import signal
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

spec = importlib.util.spec_from_file_location('joint', Path(__file__).with_name('test-nerofs-joint.py'))
joint = importlib.util.module_from_spec(spec)
spec.loader.exec_module(joint)
check, until, sh, inside, netns, ROOT = joint.check, joint.until, joint.sh, joint.inside, joint.netns, joint.ROOT

joint.HOSTS = HOSTS = {'server': '10.77.0.10', 'allowed': '10.77.0.11', 'other': '10.77.0.12', 'third': '10.77.0.13'}
MOVED = {'server': '10.77.0.110', 'allowed': '10.77.0.111'}
STANDIN, JUDGE = '10.77.0.2', '10.77.0.3'
STANDIN_URL, JUDGE_URL = f'https://{STANDIN}:8449', f'https://{JUDGE}:8787'
RELAY = '127.0.0.1:8450'
PAGE = 9090
CHAT, BOT, TOKEN = 4711, 123456789, '123456789:not-a-token-of-any-bot-there-is-0000'
MINUTE = 60
BUTTONS = {}

LINK_CHAT = '''
const { getPgPool, initDatabase } = require('./db/index');
const { CryptoShreddingService } = require('./services/CryptoShreddingService');
(async () => {
  const pool = getPgPool();
  const [chat, bot, token] = process.argv.slice(1);
  const { rows } = await pool.query("SELECT id, organization_id FROM users WHERE username = 'admin'");
  const [{ id, organization_id: org }] = rows;
  await pool.query("INSERT INTO watch_bot (bot_id, username, token) VALUES ($1, 'try_bot', $2)",
    [bot, CryptoShreddingService.wrapDEK(Buffer.from(token), 'server:telegram-watch')]);
  await pool.query("INSERT INTO watch_chats (user_id, organization_id, bot_id, chat, language) VALUES ($1, $2, $3, $4, 'en')",
    [id, org, bot, await CryptoShreddingService.sealForOrg(org, chat)]);
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
'''


class Telegram(http.server.ThreadingHTTPServer):
    """What the judge writes to, and the phone of the one who reads it."""

    def __init__(self):
        self.messages, self.hook, self.written = {}, None, []
        telegram = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])) or b'{}')
                result = telegram.take(self.path.rsplit('/', 1)[-1], body)
                said = json.dumps({'ok': True, 'result': result}).encode()
                self.send_response(200)
                self.send_header('Content-Length', str(len(said)))
                self.end_headers()
                self.wfile.write(said)

        super().__init__(('127.0.0.1', 0), Handler)
        threading.Thread(target=self.serve_forever, daemon=True).start()
        self.url = f'http://127.0.0.1:{self.server_address[1]}'

    def take(self, method, body):
        if method == 'setWebhook':
            self.hook = body
        if method == 'deleteWebhook':
            self.hook = None
        if method not in ('sendMessage', 'editMessageText'):
            return True
        number = body.get('message_id') or len(self.messages) + 1
        self.messages[number] = {row[0]['text']: row[0]['callback_data'] for row in body['reply_markup']['inline_keyboard']}
        self.written.append(body['text'])
        print(f"      Telegram: {body['text'].splitlines()[0]}", flush=True)
        return {'message_id': number}

    def tell(self, update):
        request = urllib.request.Request(self.hook['url'], json.dumps(update).encode(), {
            'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': self.hook['secret_token']})
        with OPENER.open(request, timeout=20) as answer:
            return answer.status

    def button(self, act):
        return next((data for message in reversed(self.messages.values()) for text, data in message.items()
                     if text == BUTTONS[act]), None)

    def press(self, act, limit=30):
        if until(lambda: self.button(act), limit) is None:
            raise RuntimeError(f'there is no button for {act}')
        self.tell({'callback_query': {'id': '1', 'data': self.button(act), 'from': {'id': CHAT},
                                      'message': {'chat': {'id': CHAT, 'type': 'private'}}}})

    def write(self, text):
        self.tell({'message': {'text': text, 'from': {'id': CHAT}, 'chat': {'id': CHAT, 'type': 'private'}}})


class Lab(joint.Lab):
    def network_up(self):
        super().network_up()
        for address in (STANDIN, JUDGE):
            sh('ip', 'addr', 'add', f'{address}/24', 'dev', joint.BRIDGE)
        # One authority for both, as the public ones are for everybody.
        for name, address in (('standin', STANDIN), ('judge', JUDGE)):
            sh('openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '60',
               '-keyout', self.work / f'{name}.key.pem', '-out', self.work / f'{name}.pem', '-subj', f'/CN={name}',
               '-addext', f'subjectAltName=IP:{address}', stderr=subprocess.DEVNULL)
        self.ca = self.work / 'ca.pem'
        self.ca.write_text(''.join((self.work / f'{n}.pem').read_text() for n in ('standin', 'judge')))

    # --- the three ---

    def control_plane_up(self):
        os.environ['NODE_EXTRA_CA_CERTS'] = str(self.ca)
        if 'control-plane' in self.processes:
            raise RuntimeError('it runs already')
        token, self.token = self.token, None
        if token is None:
            super().control_plane_up()
            return
        self.start_server()
        # It answers as soon as it knows who commands.
        if until(self.healthy, 90) is None or until(self.answers_people, 90) is None:
            raise RuntimeError('the server did not answer')
        self.sign_in()

    def start_server(self):
        self.start('control-plane', ['node', 'server.js'], cwd=ROOT / 'console/backend', env={
            **os.environ, **self.secrets, 'NODE_ENV': 'production', 'PORT': '8081', 'HOST': joint.CONTROL,
            'SOVEREIGN_MFA_MANDATORY': 'off', 'SOVEREIGN_DATA_DIR': str(self.work / 'data'),
            'SOVEREIGN_CONTRACT_SCHEMA_DIR': str(ROOT / 'api/contract/v4'), 'CORS_ORIGIN': f'http://{joint.CONTROL}:8081'})

    def answers_people(self):
        try:
            self.api('GET', '/stand-in')
        except (OSError, RuntimeError) as error:
            return ': 401 ' in str(error)
        return True

    def entries(self):
        return int(subprocess.run(['psql', '-Atqc', 'SELECT COUNT(*) FROM stand_in_entries', os.environ['DATABASE_URL']],
                                  capture_output=True, text=True).stdout or 0)

    def node_up(self, host, dataplane='tun', **settings):
        # What a device knows of the stand-in lies beside its key, so each needs a folder of its own.
        work, self.work = self.work, self.work / f'device-{host}'
        self.work.mkdir(exist_ok=True)
        try:
            super().node_up(host, dataplane, **settings)
        finally:
            self.work = work

    def admin(self):
        """The first administrator gets an authenticator and a chat with the bot of the outside watch."""
        self.password = self.secrets['SOVEREIGN_ADMIN_PASS']
        setup = self.api('POST', '/auth/mfa/setup', {'current_password': self.password})
        self.seed, self.step = setup['secret'], 0
        self.token = self.api('POST', '/auth/mfa/verify', {'code': self.code()})['token']
        sh('node', '-e', LINK_CHAT, CHAT, BOT, TOKEN, cwd=ROOT / 'console/backend', env={
            **os.environ, **self.secrets, 'NODE_ENV': 'production', 'SOVEREIGN_DATA_DIR': str(self.work / 'data')})

    def code(self):
        """A code of the authenticator that was not used yet."""
        while (step := int(time.time()) // 30) <= self.step:
            time.sleep(1)
        self.step = step
        key = base64.b32decode(self.seed + '=' * (-len(self.seed) % 8))
        digest = hmac.new(key, struct.pack('>Q', step), hashlib.sha1).digest()
        at = digest[-1] & 15
        return f"{(struct.unpack('>I', digest[at:at + 4])[0] & 0x7FFFFFFF) % 1_000_000:06}"

    def sign_in(self):
        self.token = None
        first = self.api('POST', '/auth/login', {'username': 'admin', 'password': self.password})
        self.token = self.api('POST', '/auth/mfa/verify', {'mfa_token': first['mfa_token'], 'code': self.code()})['token']

    def proved(self, method, path, body=None):
        return self.api(method, path, {**(body or {}), 'current_password': self.password, 'totp_code': self.code()})

    def view(self):
        return self.api('GET', '/stand-in')

    def standin_command(self):
        return [self.options.standin, '-listen-addr', STANDIN_URL.removeprefix('https://'), '-relay-listen-addr', RELAY,
                '-tls-cert', self.work / 'standin.pem', '-tls-key', self.work / 'standin.key.pem',
                '-state-dir', self.state, '-judge-url', JUDGE_URL, '-judge-key', self.judge_key,
                '-home-key', self.home_key, '-ca-file', self.ca]

    def standin_new(self, name):
        self.state = self.work / name
        self.state.mkdir(mode=0o700)
        said = sh(self.options.standin, '-init', '-state-dir', self.state, capture_output=True, text=True).stdout
        self.standin_key = re.search(r'Public key:\s+([0-9a-f]{64})', said)[1]

    def standin_up(self):
        self.start('standin', self.standin_command(), env=NO_PROXY)

    def standin_check(self):
        out = subprocess.run([str(c) for c in (*self.standin_command(), '-check')], capture_output=True, text=True, env=NO_PROXY)
        return [line for line in out.stdout.splitlines() if not line.startswith('ok')]

    def judge_up(self):
        folder = self.work / 'judge'
        folder.mkdir(exist_ok=True)
        self.start('judge', ['node', ROOT / 'judge/test/serve.js', '--folder', folder, '--host', JUDGE, '--port', '8787',
                             '--cert', self.work / 'judge.pem', '--key', self.work / 'judge.key.pem',
                             '--home-key', self.home_key, '--telegram', self.telegram.url], env=NO_PROXY)
        if until(lambda: self.judge_says() is not None, 30) is None:
            raise RuntimeError('the judge did not start')
        self.judge_key = self.judge_says()['judge_key']

    def logs(self):
        return sorted([*self.work.glob('*.log'), *self.work.glob('device-*/*.log')])

    def judge_says(self):
        try:
            with OPENER.open(f'{JUDGE_URL}/v1/key', timeout=5) as answer:
                return json.loads(answer.read())
        except OSError:
            return None

    # --- what somebody on the phone does ---

    def dark(self):
        """The power of the server is gone."""
        self.kill('control-plane')
        self.dark_at = time.monotonic()

    def asked(self):
        before = self.telegram.written.count
        waited = until(lambda: self.telegram.button('now'), 9 * MINUTE)
        check('the question comes', waited is not None, f'{time.monotonic() - self.dark_at:.0f} s in the dark')
        if waited is None:
            raise RuntimeError('no question came')
        return before

    def stands_in(self, limit=3 * MINUTE):
        return until(lambda: self.relay_keys() is not None, limit)

    def relay_keys(self):
        try:
            with OPENER.open(f'http://{RELAY}/v1/relay-keys', timeout=5) as answer:
                return json.loads(answer.read())
        except OSError:
            return None

    def page(self):
        return Page(self.ca)

    def opens_page(self, host):
        return subprocess.run(inside(host, sys.executable, '-c', 'import socket,sys;s=socket.create_connection(sys.argv[1:],2)',
                                     self.address['server'], PAGE), capture_output=True).returncode == 0

    def reaches(self, host, limit):
        return until(lambda: self.opens_page(host), limit)

    def loses(self, host, limit):
        # Twice, because one packet may be lost.
        return until(lambda: not self.opens_page(host) and not self.opens_page(host), limit)


class Page:
    """A browser on the page of the stand-in."""

    def __init__(self, ca):
        self.context, self.cookie = ssl.create_default_context(cafile=ca), None

    def ask(self, method, path, form=None):
        line = http.client.HTTPSConnection(urllib.parse.urlsplit(STANDIN_URL).netloc, context=self.context, timeout=15)
        headers = {'Origin': STANDIN_URL, 'Accept-Language': 'en', **({'Cookie': self.cookie} if self.cookie else {})}
        body = None
        if form is not None:
            body, headers['Content-Type'] = urllib.parse.urlencode(form), 'application/x-www-form-urlencoded'
        line.request(method, path, body, headers)
        answer = line.getresponse()
        text = answer.read().decode()
        for value in answer.headers.get_all('Set-Cookie') or []:
            self.cookie = value.split(';')[0]
        line.close()
        return answer.status, html.unescape(text)

    def sign_in(self, code):
        return self.ask('POST', '/sign-in', {'code': code})[0] == 303

    def block(self, name):
        _, text = self.ask('GET', '/')
        link = re.search(rf'href="(/block\?[^"]+)" aria-label="Block {re.escape(name)}"', text)
        if not link:
            raise RuntimeError(f'{name} cannot be blocked on the page')
        _, text = self.ask('GET', link[1])
        form = dict(re.findall(r'name="(form|kind|id)" value="([^"]*)"', text))
        return self.ask('POST', '/block', form)[0] == 303


def ready(lab):
    """Until the page would say it: the judge has the settings and the stand-in a box that it can open."""
    return lambda: (v := lab.view())['phase'] == 'home' and v['box']['ready'] and v['box']['sent_at'] and not lab.standin_check()


def turn_on(lab):
    lab.proved('PUT', '/stand-in', {'stand_in_url': STANDIN_URL, 'stand_in_key': lab.standin_key,
                                    'judge_url': JUDGE_URL, 'judge_key': lab.judge_key})


def codes_of(lab):
    codes = lab.proved('POST', '/stand-in/codes')['codes']
    # The next box brings them to the stand-in.
    time.sleep(10)
    return codes


def commands(lab, limit=12 * MINUTE):
    """Until the server commands again and nothing is left to read."""
    return until(lambda: (v := lab.view())['phase'] == 'home' and not v['list']['missing'] and not v['additions_wait'], limit)


def adding_waits(lab):
    try:
        lab.api('POST', '/preauth-keys', {'description': 'while it waits'})
    except RuntimeError as error:
        return 'stand_in_waits' in str(error)
    return False


def name_of(lab, host):
    nodes = lab.api('GET', '/nodes')
    nodes = nodes['nodes'] if isinstance(nodes, dict) else nodes
    node = next(n for n in nodes if n['id'] == lab.node_id[host])
    return node.get('name') or node['id']


def test_ready(lab):
    lab.home_key = lab.api('POST', '/stand-in/prepare')['home']['key']
    lab.judge_up()
    lab.standin_new('standin-1')
    lab.standin_up()
    turn_on(lab)
    waited = until(ready(lab), 4 * MINUTE)
    check('the three are ready, and every line of -check is ok', waited is not None, f'{waited or 0:.0f} s')
    view = lab.view()
    check('every device knows the stand-in', view['devices']['able'] == view['devices']['all'] == len(HOSTS), f"{view['devices']}")
    check('the stand-in sleeps', lab.relay_keys() is None and lab.page().ask('GET', '/')[0] == 404)
    # So that the devices have a map with the stand-in in it.
    time.sleep(40)


def test_nobody_answers(lab):
    lab.codes = codes_of(lab)
    lab.dark()
    check('the devices go on without the server', lab.opens_page('allowed') and lab.opens_page('other'))
    lab.asked()
    asked = time.monotonic()
    waited = lab.stands_in(8 * MINUTE)
    check('nobody answers, and the stand-in takes over', waited is not None and time.monotonic() - asked > 4 * MINUTE,
          f'{time.monotonic() - asked:.0f} s after the question')
    keys = lab.relay_keys() or {'keys': []}
    check('it names the devices to the relay', len(keys['keys']) == len(HOSTS), f"{len(keys['keys'])}")
    check('its page stays shut without a yes', lab.page().ask('GET', '/')[0] == 404)
    # A judge whose machine was changed goes on where it was.
    lab.kill('judge')
    lab.judge_up()

    for host, address in MOVED.items():
        sh('ip', '-n', netns(host), 'addr', 'flush', 'dev', 'eth0')
        sh('ip', '-n', netns(host), 'addr', 'add', f'{address}/24', 'dev', 'eth0')
    lost = not lab.opens_page('allowed')
    waited = lab.reaches('allowed', 6 * MINUTE)
    check('two devices with new addresses find each other again', waited is not None,
          f"{'' if lost else 'never lost, '}{waited or 0:.0f} s")


def test_blocks(lab):
    lab.telegram.press('people')
    waited = until(lambda: lab.page().ask('GET', '/')[0] == 200, 2 * MINUTE)
    check('with a yes on Telegram the page opens', waited is not None, f'{waited or 0:.0f} s')
    page = lab.page()
    check('no wrong code', not page.sign_in('0000-0000-0000-0000-0000-0000'))
    check('a code opens it', page.sign_in(lab.codes[0]))
    check('once', not lab.page().sign_in(lab.codes[0]))
    check('a device is blocked', page.block(lab.names['other']))
    waited = lab.loses('other', 5 * MINUTE)
    check('it loses the network', waited is not None, f'{waited or 0:.0f} s')
    check('the others do not', lab.opens_page('allowed') and lab.opens_page('third'))
    # The other computer loses its power as well: what it opened was in its memory only.
    lab.kill('standin')
    lab.standin_up()
    check('the stand-in starts again and is in command', lab.stands_in() is not None)
    page = lab.page()
    check('with another code', not page.sign_in(lab.codes[0]) and page.sign_in(lab.codes[1]))
    check('what it blocked stays blocked', not lab.opens_page('other'))

    # The server is there, writes down what was blocked, and loses its power in the same moment.
    lab.start_server()
    wrote = until(lambda: lab.entries() > 0, 2 * MINUTE)
    lab.kill('control-plane')
    check('the server loses its power right after it applied the list', wrote is not None, f'{wrote or 0:.0f} s')
    lab.control_plane_up()
    view = lab.view()
    check('the server, back again, knows of the block when it first answers',
          [e['devices'] for e in view['closed']] == [[lab.names['other']]], f"{view['phase']}, {view['list']}")
    check('the stand-in is still in command', lab.relay_keys() is not None and view['phase'] != 'home', view['phase'])
    check('another device is blocked there meanwhile', page.block(lab.names['third']))
    waited = commands(lab)
    check('the server has command back', waited is not None, f'{waited or 0:.0f} s')
    check('the stand-in sleeps again', until(lambda: lab.relay_keys() is None, 2 * MINUTE) is not None)
    check('adding goes again', not adding_waits(lab))
    closed = lab.view()['closed']
    check('each of the two is blocked once', sorted(e['devices'] for e in closed) == sorted([lab.names[h]] for h in ('other', 'third')),
          f"{[(e['number'], e['devices']) for e in closed]}")
    check('the two stay out', not lab.opens_page('other') and not lab.opens_page('third'))
    for entry in closed:
        lab.api('POST', f"/stand-in/closed/{entry['id']}/lift")
    waited = [lab.reaches(h, 3 * MINUTE) for h in ('other', 'third')]
    check('and come back when they are unblocked', None not in waited, f'{waited}')
    check('the three are ready again', until(ready(lab), 4 * MINUTE) is not None, f'{lab.standin_check()}')


def survive(lab):
    """Dark, a yes to the question and to blocking: answers a page that is signed in."""
    lab.asked()
    lab.telegram.press('now')
    lab.telegram.press('people')
    page = lab.page()
    if until(lambda: page.ask('GET', '/')[0] == 200, 3 * MINUTE) is None:
        raise RuntimeError('the page does not open')
    check('the stand-in is in command with a yes', True, f'{time.monotonic() - lab.dark_at:.0f} s in the dark')
    return page


def test_twice(lab):
    lab.codes = codes_of(lab)
    lab.dark()
    page = survive(lab)
    check('first survival: a device is blocked', page.sign_in(lab.codes[0]) and page.block(lab.names['other']))
    check('it loses the network', lab.loses('other', 5 * MINUTE) is not None)
    lab.telegram.press('stop')
    check('somebody ends it while the server is away', until(lambda: lab.relay_keys() is None, 4 * MINUTE) is not None)
    time.sleep(MINUTE)  # until the judge heard that it ended
    lab.telegram.write('/survival')
    page = survive(lab)
    check('the used code counts no more', not page.sign_in(lab.codes[0]))
    # The server has said nothing meanwhile, so it has forgotten none of them.
    check('one that was not used does, and another device is blocked', page.sign_in(lab.codes[1]) and page.block(lab.names['third']))
    check('it loses the network', lab.loses('third', 5 * MINUTE) is not None)
    check('the first one stays out', not lab.opens_page('other'))

    lab.control_plane_up()
    waited = commands(lab)
    check('the server has read both lists and has command back', waited is not None, f"{waited or 0:.0f} s, {lab.view()['list']}")
    closed = lab.view()['closed']
    # The second list says again what the first one closed, for devices that were off.
    check('with what was blocked in each', {d for e in closed if not e['lifted_at'] for d in e['devices']}
          == {lab.names[h] for h in ('other', 'third')},
          f"{[(e['number'], e['devices']) for e in closed]}")
    for entry in closed:
        if not entry['lifted_at']:
            lab.api('POST', f"/stand-in/closed/{entry['id']}/lift")
    check('both come back when they are unblocked',
          lab.reaches('other', 3 * MINUTE) is not None and lab.reaches('third', 3 * MINUTE) is not None)
    check('the three are ready again', until(ready(lab), 4 * MINUTE) is not None, f'{lab.standin_check()}')


def test_line(lab):
    written = len(lab.telegram.written)
    # The server and the stand-in are on one machine here, so what the server sends comes over lo. The devices come from outside.
    sh('nft', '-f', '-', text=True, input=f'''table ip cut {{
        chain in {{
            type filter hook input priority 0;
            iif lo ip daddr {STANDIN} tcp dport 8449 drop;
        }}
    }}''')
    try:
        began, slept, commanded = time.monotonic(), True, True
        while time.monotonic() - began < 8 * MINUTE:
            slept = slept and lab.relay_keys() is None
            commanded = commanded and lab.view()['phase'] == 'home'
            time.sleep(10)
        view = lab.view()
        check('the console says that the stand-in is silent', view['stand_in']['trouble'] == 'silent', f"{view['stand_in']['trouble']}")
        check('the server stays in command', commanded)
        check('the stand-in sleeps', slept)
        check('nobody is asked', not any('hours' in t or 'primary server' in t for t in lab.telegram.written[written:]),
              f'{lab.telegram.written[written:]}')
        check('the devices go on', lab.opens_page('allowed') and lab.opens_page('other'))
        check('the server adds as ever, because nobody else commands', not adding_waits(lab))
    finally:
        sh('nft', 'delete', 'table', 'ip', 'cut')
    check('the three are ready again', until(ready(lab), 3 * MINUTE) is not None, f'{lab.standin_check()}')


def test_drill(lab):
    lab.codes = codes_of(lab)
    lab.proved('POST', '/stand-in/drill')
    lab.dark_at = time.monotonic()
    page = survive(lab)
    check('a device is blocked', page.sign_in(lab.codes[0]) and page.block(lab.names['third']))
    waited = lab.loses('third', 4 * MINUTE)
    print(f"      with the server running the device {'leaves after %.0f s' % waited if waited is not None else 'stays until the end'}", flush=True)
    check('the others go on', lab.opens_page('allowed') and lab.opens_page('other'))
    lab.sign_in()
    lab.api('DELETE', '/stand-in/drill')
    check('at the end the server has it blocked', until(lambda: [e['devices'] for e in lab.view()['closed'] if not e['lifted_at']]
                                                      == [[lab.names['third']]], 2 * MINUTE) is not None)
    check('it is out', lab.loses('third', 2 * MINUTE) is not None)
    check('the server has command back', commands(lab) is not None, f"{lab.view()['list']}")
    for entry in lab.view()['closed']:
        if not entry['lifted_at']:
            lab.api('POST', f"/stand-in/closed/{entry['id']}/lift")
    check('it comes back when it is unblocked', lab.reaches('third', 3 * MINUTE) is not None)
    check('the three are ready again', until(ready(lab), 4 * MINUTE) is not None, f'{lab.standin_check()}')


def judge_lost(lab):
    """The judge comes back as another one while the server is dark and two blocks were not read. One is then made here too."""
    lab.codes = codes_of(lab)
    lab.dark()
    page = survive(lab)
    check('before the judge is lost: two devices are blocked',
          page.sign_in(lab.codes[0]) and page.block(lab.names['other']) and page.block(lab.names['third']))
    check('both lose the network', lab.loses('other', 5 * MINUTE) is not None and lab.loses('third', MINUTE) is not None)
    # Both are away when the server comes back, and the judge comes back as another one.
    lab.stop('standin')
    empty_judge(lab)
    lab.control_plane_up()
    waited = until(lambda: lab.view()['judge']['trouble'] not in (None, 'silent'), 3 * MINUTE)
    check('the console says that it is not the judge it knows', waited is not None, f"{lab.view()['judge']['trouble']}")
    turn_on(lab)
    lab.standin_up()
    waited = until(lambda: lab.view()['list']['trouble'] == 'other_judge', 4 * MINUTE)
    view = lab.view()
    check('the page says that blocks are left there, and whose', waited is not None
          and view['list']['left'] == sorted(lab.names[h] for h in ('other', 'third')), f"{view['list']}")
    lab.api('POST', f"/nodes/{lab.node_id['third']}/quarantine", {'reason': 'lost'})
    check('one of them is blocked here as well, the other is left', lab.view()['list']['left'] == [lab.names['other']])


def empty_judge(lab):
    lab.stop('judge')
    shutil.rmtree(lab.work / 'judge')
    old = lab.judge_key
    lab.judge_up()
    check('the judge has another key', lab.judge_key != old)


def test_copy(lab):
    judge_lost(lab)
    copy = sh('pg_dump', '--clean', '--if-exists', os.environ['DATABASE_URL'], capture_output=True, text=True).stdout
    lab.stop('standin')
    former = lab.state, lab.standin_key
    lab.standin_new('standin-2')
    lab.standin_up()
    turn_on(lab)
    check('a new stand-in, and the three are ready', until(ready(lab), 4 * MINUTE) is not None, f'{lab.standin_check()}')
    time.sleep(40)

    for name in ('control-plane', 'standin'):
        lab.stop(name)
    sh('psql', '-Xq1', '-v', 'ON_ERROR_STOP=1', os.environ['DATABASE_URL'], input=copy, text=True, stdout=subprocess.DEVNULL)
    lab.state, lab.standin_key = former
    lab.standin_up()
    lab.control_plane_up()
    turn_on(lab)
    check('the server is loaded from the copy, and the three are ready', until(ready(lab), 4 * MINUTE) is not None, f'{lab.standin_check()}')
    check('its page warns again', until(lambda: lab.view()['list']['trouble'] == 'other_judge', 2 * MINUTE) is not None, f"{lab.view()['list']}")
    opened, began = set(), time.monotonic()
    while time.monotonic() - began < 65 * MINUTE:
        opened |= {host for host in ('other', 'third') if lab.opens_page(host)}
        time.sleep(10)
    check('nothing opens, also once the grant of the lost judge is over', not opened, f'{opened}')
    check('the others go on', lab.opens_page('allowed'))

    lab.sign_in()
    empty_judge(lab)
    turn_on(lab)
    check('another judge once more, and the three are ready', until(ready(lab), 4 * MINUTE) is not None, f'{lab.standin_check()}')
    lab.codes = codes_of(lab)
    lab.dark()
    page = survive(lab)
    check('the next survival works: a device is blocked', page.sign_in(lab.codes[0]) and page.block(lab.names['allowed']))
    check('it loses the network', lab.loses('allowed', 5 * MINUTE) is not None)
    lab.control_plane_up()
    check('and the server has command back', commands(lab) is not None, f"{lab.view()['list']}")
    view = lab.view()
    print(f"      closed {[(e['number'], e['devices']) for e in view['closed']]}, list {view['list']}", flush=True)
    check('all three stay out', not any(lab.opens_page(h) for h in ('allowed', 'other', 'third')))


def test_emptied(lab):
    judge_lost(lab)
    # "Another judge" in the steps for the other computer: a new key of the stand-in, in a new folder. One device is off then.
    lab.stop('standin')
    lab.stop('node-server')
    lab.standin_new('standin-2')
    lab.standin_up()
    turn_on(lab)
    waited = until(ready(lab), 4 * MINUTE)
    check('a new stand-in, and the three are ready', waited is not None, f'{waited or 0:.0f} s, {lab.standin_check()}')
    check('the page warns no more', lab.view()['list']['trouble'] is None, f"{lab.view()['list']}")
    check('adding goes again', not adding_waits(lab))
    lab.node_up('server')
    # As long as the last grant of the lost judge runs, the devices take nothing from home that opens.
    changed, never = time.monotonic(), True
    while time.monotonic() - changed < 65 * MINUTE and not lab.opens_page('other'):
        never = never and not lab.opens_page('third')
        time.sleep(10)
    check('the device that nobody blocked here comes back once that grant is over', lab.opens_page('other'),
          f'{(time.monotonic() - changed) / MINUTE:.0f} min')
    for _ in range(12):
        never = never and not lab.opens_page('third')
        time.sleep(5)
    check('the one that was blocked here as well was never in the network', never)
    lab.sign_in()

    lab.codes = codes_of(lab)
    lab.dark()
    page = survive(lab)
    check('the next survival works: a device is blocked', page.sign_in(lab.codes[0]) and page.block(lab.names['allowed']))
    check('it loses the network', lab.loses('allowed', 5 * MINUTE) is not None)
    lab.control_plane_up()
    check('and the server has command back', commands(lab) is not None, f"{lab.view()['list']}")
    check('with the block', not lab.opens_page('allowed') and lab.opens_page('other') and not lab.opens_page('third'))


TESTS = {'ready': test_ready, 'nobody': test_nobody_answers, 'blocks': test_blocks, 'twice': test_twice, 'line': test_line, 'drill': test_drill,
         'emptied': test_emptied, 'copy': test_copy}


def main():
    global OPENER, NO_PROXY
    parser = argparse.ArgumentParser(description='Survival mode, whole')
    parser.add_argument('--node', type=Path, required=True, help='sovereign-node binary')
    parser.add_argument('--standin', type=Path, required=True, help='neronet-standin binary')
    parser.add_argument('--without', nargs='*', default=[], choices=[name for name in TESTS if name != 'ready'])
    parser.add_argument('--logs', type=Path, help='where to keep the logs of the programs')
    options = parser.parse_args()
    options.node, options.standin = options.node.resolve(), options.standin.resolve()
    if os.geteuid() != 0:
        sys.exit('run as root on a disposable machine: it creates interfaces and namespaces')
    for variable in ('DATABASE_URL', 'VALKEY_URL'):
        if variable not in os.environ:
            sys.exit(f'{variable} is not set')
    if Path('/sys/class/net', joint.BRIDGE).exists():
        sys.exit('interfaces of an earlier run are still there; remove them first')
    texts = subprocess.run(['node', '--input-type=module', '-e', f"""
        import {{ buttonText }} from '{ROOT}/judge/src/texts.js';
        console.log(JSON.stringify(Object.fromEntries(['now', 'people', 'stop'].map((act) => [act, buttonText('en', act)]))));"""],
        check=True, capture_output=True, text=True).stdout
    BUTTONS.update(json.loads(texts))

    os.environ['SOVEREIGN_TRANSPORT_CEILING'] = 'udp,derp'
    signal.signal(signal.SIGTERM, lambda *_: sys.exit('stopped'))
    with tempfile.TemporaryDirectory(prefix='survival-') as directory:
        os.chmod(directory, 0o711)
        lab = Lab(options, Path(directory))
        done = False
        try:
            lab.network_up()
            OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(
                context=ssl.create_default_context(cafile=lab.ca)))
            NO_PROXY = {**{k: v for k, v in os.environ.items() if not k.lower().endswith('_proxy')}, 'SSL_CERT_FILE': str(lab.ca)}
            for name in [k for k in os.environ if k.lower().endswith('_proxy')]:
                del os.environ[name]
            lab.telegram = Telegram()
            lab.control_plane_up()
            lab.admin()
            os.environ['SSL_CERT_FILE'] = str(lab.ca)
            lab.nodes_up()
            lab.start('page', inside('server', sys.executable, '-m', 'http.server', PAGE, '--directory', lab.ca.parent / 'data'))
            lab.names = {host: name_of(lab, host) for host in HOSTS}
            # The relay is not in this test, but the stand-in has to name its devices.
            lab.api('PUT', '/organizations/org-default/transports', {'allowed_transports': ['udp', 'derp']})
            if not all(lab.reaches(h, 60) for h in HOSTS if h != 'server'):
                raise RuntimeError('the devices do not reach each other')
            for name, test in TESTS.items():
                if name not in options.without:
                    print(f'--- {name}, {time.strftime("%H:%M:%S")}', flush=True)
                    test(lab)
            done = True
        finally:
            for name in list(lab.processes):
                lab.stop(name)
            if options.logs:
                options.logs.mkdir(parents=True, exist_ok=True)
                for log in lab.logs():
                    shutil.copy(log, options.logs)
            if not done or joint.failures:
                for log in lab.logs():
                    print(f'--- {log.name}\n' + '\n'.join(log.read_text(errors='replace').splitlines()[-25:]))
            lab.network_down()
    if joint.failures:
        sys.exit(f'{len(joint.failures)} failed: ' + '; '.join(joint.failures))
    print('all passed')


if __name__ == '__main__':
    main()

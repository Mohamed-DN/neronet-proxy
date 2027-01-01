#!/usr/bin/env python3
"""Cuts the power of a NeroNet server again and again while it is busy, and checks what comes back.

PostgreSQL, Valkey, the control plane and real nodes run with all their files on one disk that forgets what was not
synced (power_disk.py). At a random moment everything is killed at once and the disk loses its unsynced writes. Then
all of it starts again in a random order, each started anew when it ends, as `restart: unless-stopped` does.

  first start   cut while the tables are made, until that has gone through
  busy          cut while rules are written, changed and deleted, devices enrol and replace their keys
  away          the server comes back after hours, and also with an empty Valkey

After every cut: each change that was confirmed is there, each that was not is there whole or not at all, every device
is back under its name and nobody enrolled twice, no alert was given, and no file is left over.

    sudo python3 scripts/dev/test-power-cut.py --node ./sovereign-node [--cuts 30] [--seed 1]

Needs node, the PostgreSQL server and Valkey or Redis, and console/backend with its dependencies installed.
"""
import argparse
import contextlib
import json
import os
from pathlib import Path
import pwd
import random
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

sys.dont_write_bytecode = True
from power_disk import Disk  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
DATABASE, VALKEY, CONTROL, SOCKS, TUNNEL = 25432, 26379, 28081, 28100, 28200
NODES, GUESTS = 2, 6
# That the first administrator is new is told, and is true. So is that the timer of main(), one hour long, runs out soon.
ALARMS = "SELECT subject FROM alerts_told WHERE subject NOT LIKE 'administrator:%' AND subject NOT LIKE 'confirm:%'"
failures = []


def check(what, good, detail=''):
    if not good:
        failures.append(what)
        print(f'FAIL  {what}  {detail}'.rstrip(), flush=True)
    return good


def until(condition, limit):
    end = time.monotonic() + limit
    while time.monotonic() < end:
        with contextlib.suppress(OSError, RuntimeError, subprocess.CalledProcessError):
            if (result := condition()) not in (None, False):
                return result
        time.sleep(0.1)
    return None


class Refused(RuntimeError):
    def __init__(self, status, text):
        super().__init__(f'{status} {text}')
        self.status = status


class Server:
    def __init__(self, options, folder):
        self.options, self.folder = options, folder
        self.disk = Disk(folder, 700)
        self.root = self.disk.path
        self.logs = folder / 'logs'
        self.logs.mkdir()
        self.running, self.off, self.token = {}, True, None
        self.lock = threading.Lock()
        self.postgres = next(iter(sorted(Path('/usr/lib/postgresql').glob('*/bin'), reverse=True)), None)
        self.valkey = shutil.which('valkey-server') or shutil.which('redis-server')
        if not self.postgres or not self.valkey:
            sys.exit('PostgreSQL and Valkey (or Redis) have to be installed')
        self.user = pwd.getpwnam('postgres')
        clean = {k: v for k, v in os.environ.items() if not k.lower().endswith('_proxy')}
        self.secrets = {
            'SOVEREIGN_ADMIN_PASS': secrets.token_hex(16),
            **{f'SOVEREIGN_{name}': secrets.token_hex(32) for name in (
                'JWT_SECRET', 'REFRESH_SECRET', 'AUDIT_HMAC_SECRET', 'SHRED_KEK_SECRET', 'REGISTRATION_TOKEN')}}
        self.console_env = {
            **clean, **self.secrets, 'NODE_ENV': 'production', 'PORT': str(CONTROL), 'HOST': '127.0.0.1',
            'DATABASE_URL': f'postgresql://neronet@127.0.0.1:{DATABASE}/neronet',
            'VALKEY_URL': f'redis://127.0.0.1:{VALKEY}', 'SOVEREIGN_MFA_MANDATORY': 'off',
            'SOVEREIGN_DATA_DIR': str(self.root / 'console'), 'CORS_ORIGIN': f'http://127.0.0.1:{CONTROL}',
            'SOVEREIGN_CONTRACT_SCHEMA_DIR': str(ROOT / 'api/contract/v4')}
        self.node_env = {**clean, 'SOVEREIGN_ALLOW_INSECURE_CONTROL': 'true',
                         'SOVEREIGN_REGISTRATION_TOKEN': self.secrets['SOVEREIGN_REGISTRATION_TOKEN']}
        self.devices = []
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

        database = self.root / 'postgres'
        database.mkdir()
        os.chown(database, self.user.pw_uid, self.user.pw_gid)
        os.chmod(folder, 0o755)
        self.as_postgres('initdb', '-D', database, '-U', 'neronet', '--auth=trust', '-E', 'UTF8', '--locale=C')
        (self.root / 'valkey').mkdir()
        (self.root / 'console').mkdir()
        os.sync()

    def as_postgres(self, program, *args, **kwargs):
        return subprocess.run([str(self.postgres / program), *map(str, args)], check=True, capture_output=True, text=True,
                              user=self.user.pw_uid, group=self.user.pw_gid, extra_groups=[], cwd='/', **kwargs).stdout

    # --- the programs ------------------------------------------------------------------------------------------

    def commands(self):
        yield 'postgres', dict(args=[self.postgres / 'postgres', '-D', self.root / 'postgres', '-p', DATABASE, '-h', '127.0.0.1',
                                     '-k', ''], user=self.user.pw_uid, group=self.user.pw_gid, extra_groups=[], cwd='/')
        yield 'valkey', dict(args=[self.valkey, '--port', VALKEY, '--bind', '127.0.0.1', '--dir', self.root / 'valkey'])
        yield 'console', dict(args=['node', 'server.js'], cwd=ROOT / 'console/backend', env=self.console_env)
        for number in self.devices:
            yield f'node{number}', self.device(number)

    def device(self, number):
        return dict(args=[self.options.node, '-control-url', f'http://127.0.0.1:{CONTROL}', '-dataplane', 'netstack', '-identity',
                          self.root / f'node{number}/identity.key', '-socks-addr', f'127.0.0.1:{SOCKS + number}', '-http-addr=',
                          f'-wg-listen-port={TUNNEL + number}',
                          *(['-enable-exit'] if number == 0 else [])], env=self.node_env)

    def keep(self, name, args, wait=0.0, **how):
        """Runs a program until the power goes: one that ends is started again."""
        def run():
            time.sleep(wait)
            while True:
                with self.lock:
                    if self.off:
                        return
                    with open(self.logs / f'{name}.log', 'ab') as log:
                        self.running[name] = process = subprocess.Popen(
                            [str(a) for a in args], stdout=log, stderr=subprocess.STDOUT, start_new_session=True, **how)
                process.wait()
                time.sleep(0.5)
        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        self.threads.append(thread)

    def power_on(self, only=None):
        self.off, self.threads = False, []
        for name, how in list(self.commands()):
            if only is None or name in only:
                self.keep(name, wait=random.uniform(0, 2) if only is None else 0, **how)

    def join(self, number):
        self.devices.append(number)
        (self.root / f'node{number}').mkdir()
        self.keep(f'node{number}', **self.device(number))

    def power_cut(self, names):
        """The disk first, so that nothing is written by who dies a moment later."""
        with self.lock:
            self.off = True
            self.disk.cut(names)
            gone = []
            for process in self.running.values():
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGSTOP)
                    # Those of PostgreSQL have groups of their own. Stopped, it makes no new ones.
                    gone += [int(c) for c in subprocess.run(['pgrep', '-P', str(process.pid)], stdout=subprocess.PIPE,
                                                            text=True).stdout.split()]
                    os.killpg(process.pid, signal.SIGKILL)
            for child in gone:
                with contextlib.suppress(ProcessLookupError):
                    os.kill(child, signal.SIGKILL)
        for thread in self.threads:
            thread.join(30)
        if until(lambda: not any(Path(f'/proc/{child}').exists() for child in gone), 20) is None:
            raise RuntimeError('not every program has ended')
        self.running = {}
        self.disk.back()

    # --- asking -----------------------------------------------------------------------------------------------

    def api(self, method, path, body=None):
        request = urllib.request.Request(
            f'http://127.0.0.1:{CONTROL}/api{path}', method=method, data=None if body is None else json.dumps(body).encode(),
            headers={'Content-Type': 'application/json', **({'Authorization': f'Bearer {self.token}'} if self.token else {})})
        try:
            with self.opener.open(request, timeout=20) as response:
                return json.loads(response.read() or b'null')
        except urllib.error.HTTPError as error:
            raise Refused(error.code, error.read()[:300]) from error

    def sign_in(self):
        self.token = None
        self.token = self.api('POST', '/auth/login', {
            'username': 'admin', 'password': self.secrets['SOVEREIGN_ADMIN_PASS']})['token']

    def healthy(self):
        self.api('GET', '/health')
        return True

    def sql(self, query):
        out = self.as_postgres('psql', '-h', '127.0.0.1', '-p', DATABASE, '-U', 'neronet', '-d', 'neronet', '-qAt', '-F', '\t', '-c', query)
        return [line.split('\t') for line in out.splitlines()]

    def make_database(self):
        self.power_on(only={'postgres'})
        if until(lambda: subprocess.run([self.postgres / 'pg_isready', '-h', '127.0.0.1', '-p', str(DATABASE), '-U', 'neronet'],
                                        stdout=subprocess.DEVNULL).returncode == 0, 30) is None:
            raise RuntimeError('PostgreSQL does not start')
        self.as_postgres('createdb', '-h', '127.0.0.1', '-p', DATABASE, '-U', 'neronet', 'neronet')

    def files(self):
        """What the console and the devices keep, by name."""
        return sorted(str(p.relative_to(self.root)) for part in ('console', *(f'node{n}' for n in self.devices))
                      for p in (self.root / part).rglob('*') if p.is_file())


class Work:
    """An administrator who changes something all the time, and remembers what was confirmed."""

    def __init__(self, server):
        self.server, self.rules, self.open = server, {}, None
        self.done, self.rotations, self.number, self.unexpected = 0, 0, 0, []

    def rule(self):
        self.number += 1
        port = 1024 + self.number
        return {'source_cidr': '100.64.0.0/10', 'destination_cidr': '100.64.9.9/32', 'protocol': 'TCP', 'port_start': port,
                'port_end': port, 'action': 'ACCEPT', 'priority': 10, 'description': f'rule {self.number}'}

    def step(self):
        kind = random.choices(('create', 'change', 'delete', 'key'), (5, 4, 2, 1))[0]
        if kind == 'key':
            node = random.choice(self.server.sql("SELECT id FROM nodes WHERE key_rotation_requested_at IS NULL") or [[None]])[0]
            if node:
                self.server.api('POST', f'/nodes/{node}/rotate-key', {})
                self.rotations += 1
            return
        if kind == 'create' or not self.rules:
            name, before, after = f'acl-power-{self.number + 1}', None, self.rule()
            call = ('POST', '/acl/rules', {'id': name, **after})
        else:
            name = random.choice(list(self.rules))
            before = self.rules[name]
            after = {**before, **{k: self.rule()[k] for k in ('port_start', 'port_end', 'description')}} if kind == 'change' else None
            call = ('PUT', f'/acl/rules/{name}', after) if after else ('DELETE', f'/acl/rules/{name}')
        self.open = (name, before, after)
        self.server.api(*call)
        self.settle(after)
        self.done += 1

    def settle(self, state):
        name = self.open[0]
        self.rules.pop(name, None)
        if state:
            self.rules[name] = state
        self.open = None

    def until_cut(self):
        while not self.server.off:
            time.sleep(0.12)  # one administrator may ask 600 times a minute, and a fast machine does more
            try:
                self.step()
            except Refused as error:
                # While it goes down the console may still say that its database does not answer.
                if not self.server.off and error.status < 500:
                    self.unexpected.append(str(error))
            except (OSError, ValueError, subprocess.CalledProcessError, TimeoutError):
                pass
            except Exception as error:  # http.client has several for an answer that breaks off
                if type(error).__module__ != 'http.client':
                    raise
            if self.open:
                return  # Whether it was done is seen after the cut.

    def compare(self, where):
        found = {r['id']: r for r in self.server.api('GET', '/acl/rules')['rules'] if r['id'].startswith('acl-power-')}

        def same(state, rule):
            return state is None and rule is None or bool(state and rule) and all(rule[k] == v for k, v in state.items())
        if self.open:
            name, before, after = self.open
            state = next((s for s in (after, before) if same(s, found.get(name))), 'half')
            if check(f'{where}: a change that was cut off is there or is not', state != 'half', f'{found.get(name)} of {self.open}'):
                self.settle(state)
            else:
                self.open = None
        wrong = [n for n in {*found, *self.rules} if not same(self.rules.get(n), found.get(n))]
        check(f'{where}: all {len(self.rules)} confirmed rules are as they were', not wrong,
              [(self.rules.get(n), found.get(n)) for n in wrong][:2])
        check(f'{where}: no request was refused', not self.unexpected, self.unexpected[:2])
        self.unexpected = []


def back(server, work, where, limit=60, devices=True):
    """Everything has to come back without anybody's help."""
    if not check(f'{where}: the console answers again', until(server.healthy, limit) is not None):
        raise RuntimeError('the server did not come back, see its logs')
    if server.token:
        # With the session from before the cut: also when Valkey has forgotten everything.
        try:
            server.api('GET', '/acl/rules')
        except Refused as error:
            if error.status != 401:
                raise
            server.sign_in()
    else:
        server.sign_in()
    work.compare(where)
    if not devices:
        return
    since = server.sql('SELECT pg_postmaster_start_time()')[0][0]

    def heard():
        rows = server.sql(f"SELECT count(*) FROM nodes WHERE last_heartbeat > '{since}'")
        return int(rows[0][0]) >= len(server.devices)
    came = until(heard, limit) is not None
    rows = server.sql('SELECT id, last_heartbeat, admission_hold FROM nodes')
    check(f'{where}: all {len(server.devices)} devices are back', came, rows)
    check(f'{where}: under their old names', len(rows) == len(server.devices), rows)
    alerts = server.sql(ALARMS)
    check(f'{where}: nobody was alarmed', not alerts, alerts)


def first_start(server, cuts):
    """The tables are made in many steps. Cut in the middle of them, it goes on where it was."""
    server.make_database()
    until(lambda: server.sql('SELECT 1'), 10)
    os.sync()
    server.power_cut(True)
    done = []
    for _ in range(cuts):
        server.power_on(only={'postgres', 'valkey', 'console'})
        until(lambda: int(server.sql('SELECT count(*) FROM _migrations')[0][0]) > max([0, *done]), 20)
        time.sleep(random.uniform(0, 0.15))
        with contextlib.suppress(subprocess.CalledProcessError):
            done.append(int(server.sql('SELECT count(*) FROM _migrations')[0][0]))
        server.power_cut(random.random() < 0.7)
    print(f'      cut {cuts} times while the tables were made, with {done} steps done', flush=True)
    return cuts


def schema(server, database):
    out = server.as_postgres('pg_dump', '-s', '-h', '127.0.0.1', '-p', DATABASE, '-U', 'neronet', database)
    return [line for line in out.splitlines() if not line.startswith(('\\restrict', '\\unrestrict'))]


def same_tables(server):
    """Compared with a database whose tables were made at once."""
    server.as_postgres('createdb', '-h', '127.0.0.1', '-p', DATABASE, '-U', 'neronet', 'whole')
    env = {**server.console_env, 'DATABASE_URL': f'postgresql://neronet@127.0.0.1:{DATABASE}/whole'}
    subprocess.run(['node', '-e', "const m = require('./db/migrator'); const { Pool } = require('pg');"
                    "const p = new Pool({ connectionString: process.env.DATABASE_URL });"
                    "(m.runMigrations || m)(p).then(() => p.end())"],
                   cwd=ROOT / 'console/backend', env=env, check=True, stdout=subprocess.DEVNULL)
    one, other = schema(server, 'neronet'), schema(server, 'whole')
    check('the tables are those of a start without a cut', len(one) > 1000 and one == other, set(one) ^ set(other))
    server.as_postgres('dropdb', '-h', '127.0.0.1', '-p', DATABASE, '-U', 'neronet', 'whole')


def pass_hours(server, hours):
    """As if the server had been off for so long: everything it wrote is older."""
    server.power_on(only={'postgres'})
    until(lambda: server.sql('SELECT 1'), 30)
    server.sql(f"UPDATE nodes SET last_heartbeat = last_heartbeat - INTERVAL '{hours} hours'")
    server.sql(f"UPDATE dead_man_switch SET updated_at = updated_at - INTERVAL '{hours} hours', "
               f"next_deadline_at = next_deadline_at - INTERVAL '{hours} hours'")
    os.sync()
    server.power_cut(True)


def main(options, folder):
    server = Server(options, folder)
    work = Work(server)
    try:
        cuts = first_start(server, options.first_cuts)
        server.devices = list(range(NODES))
        for number in server.devices:
            (server.root / f'node{number}').mkdir()
        server.power_on()
        back(server, work, 'after the first start', 120)
        same_tables(server)
        server.sql("""INSERT INTO dead_man_switch (id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds, next_deadline_at)
                      SELECT 'dms-power', id, 'personal_user', 'x', 3600, NOW() + INTERVAL '1 hour' FROM users WHERE username = 'admin'""")
        files = None
        for turn in range(1, options.cuts + 1):
            hand = threading.Thread(target=work.until_cut, daemon=True)
            hand.start()
            if turn % 5 == 0 and len(server.devices) < NODES + GUESTS:
                server.join(len(server.devices))
            time.sleep(random.uniform(0.2, 6))
            names = random.random() < 0.7
            server.power_cut(names)
            hand.join(30)
            cuts += 1
            extra = ''
            if turn % 7 == 0:
                shutil.rmtree(server.root / 'valkey')
                (server.root / 'valkey').mkdir()
                extra += ', Valkey empty'
            if turn % 6 == 0:
                pass_hours(server, 5)
                extra += ', off for hours'
            server.power_on()
            if turn % 4 == 0:  # and again before all of it is up
                time.sleep(random.uniform(0.5, 4))
                server.power_cut(names)
                cuts += 1
                extra += ', cut again at the start'
                server.power_on()
            began = time.monotonic()
            # A device that is up before the console asks again every 15 s: two of three cuts come before that.
            back(server, work, f'cut {turn}{extra}', devices=turn % 3 == 0)
            print(f'      cut {turn}{extra}: back in {time.monotonic() - began:.0f} s, {len(work.rules)} rules, '
                  f'{len(server.devices)} devices', flush=True)
            if turn == options.cuts // 2:
                files = len(server.files()) / len(server.devices)

        # The looks that happen once a minute, after hours without power.
        server.power_cut(True)
        cuts += 1
        pass_hours(server, 5)
        server.power_on()
        back(server, work, 'at the end')
        done = until(lambda: server.sql('SELECT count(*) FROM nodes WHERE key_rotation_requested_at IS NOT NULL') == [['0']], 90)
        check('every key that was to be replaced is', done is not None)
        time.sleep(options.watch)
        alerts = server.sql(ALARMS)
        check('nobody is alarmed after hours without power', not alerts, alerts)
        left = server.sql("SELECT round(extract(epoch FROM next_deadline_at - NOW()))::int FROM dead_man_switch WHERE status = 'active'")
        check('a timer got back the hours without power', left and int(left[0][0]) > 0, left)
        told = server.sql("SELECT count(*) FROM alerts_told WHERE subject LIKE 'confirm:%'")
        check('that it runs out soon is told once, whatever was cut', told == [['1']], told)
        server.sign_in()
        report = server.api('GET', '/audit/verify')['verification']
        check('the audit log holds together', report.get('valid') is True, report)
        server.as_postgres('pg_dump', '-h', '127.0.0.1', '-p', DATABASE, '-U', 'neronet', '-f', '/dev/null', 'neronet')
        now = server.files()
        check('no unfinished file is left', not [f for f in now if '.tmp' in f or f.endswith('.part') or f.endswith('.new')], now)
        check('the files do not become more', len(now) / len(server.devices) <= files + 1, now)
        print(f'{"FAILED" if failures else "ok"}: {cuts} power cuts, {work.done} rule changes confirmed, {work.rotations} keys '
              f'replaced, {len(server.devices)} devices, {len(failures)} failures')
    except BaseException:
        for log in sorted(server.logs.iterdir()):
            print(f'--- {log.name}\n' + log.read_text(errors='replace')[-3000:], file=sys.stderr)
        raise
    finally:
        if not server.off:
            server.power_cut(False)
        if options.keep_logs:
            shutil.copytree(server.logs, options.keep_logs, dirs_exist_ok=True)
        server.disk.remove()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--node', type=Path, required=True)
    parser.add_argument('--cuts', type=int, default=30)
    parser.add_argument('--first-cuts', type=int, default=6)
    parser.add_argument('--watch', type=int, default=75, help='seconds to look on at the end')
    parser.add_argument('--seed', type=int, default=None)
    parser.add_argument('--keep-logs', type=Path)
    chosen = parser.parse_args()
    chosen.node = chosen.node.resolve()
    if os.geteuid() != 0:
        sys.exit('run as root: a disk is mounted')
    chosen.seed = random.randrange(10**6) if chosen.seed is None else chosen.seed
    random.seed(chosen.seed)
    print(f'seed {chosen.seed}', flush=True)
    with tempfile.TemporaryDirectory(prefix='power-', dir=os.environ.get('NERONET_TEST_DIR')) as place:
        main(chosen, Path(place))
    sys.exit(1 if failures else 0)

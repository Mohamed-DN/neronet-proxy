#!/usr/bin/env python3
"""Mount a real NeroFS export through a real NeroNet mesh and check what each side promises the other.

Builds a small network on this machine: the control plane, and three hosts in network namespaces, each with
`sovereign-node -dataplane tun`. An unmodified nerofs-server listens on the overlay address of the first host.
The second host mounts the export with the kernel's NFS client; the third is a member with no rule for it.

  files      what is written through the mesh reads back identical, and never crosses the wire in the clear
  breaks     a file being written stays whole when nerofs-server is killed, and when the server's node restarts
  speed      a large file through the mesh and beside it: the numbers are printed, only a collapse fails the run
  rules      only the allowed device reaches the file port, and only that port
  sender     a device cannot use the overlay address of another
  cut-off    a rule change and a quarantine stop new and open connections within CUT_LIMIT seconds
  return     the device gets its access back after the quarantine is lifted
  person     the server's node says whose device is calling, and takes it back within CUT_LIMIT seconds
  files of   a second nerofs-server that asks the node who is calling: a file belongs to the device's person,
  a person   whatever the client claims; nobody else gets in; a person taken back ends the open connection

Each check has its opposite: a closed port was open before the rule, and the capture that must not show the
data does show it on the plain listener. Nothing is skipped unless asked: a missing tool or module fails the run.

Run as root on a disposable machine, with an empty database:

  DATABASE_URL=postgresql://... VALKEY_URL=redis://... \\
    scripts/dev/test-nerofs-joint.py --node ./sovereign-node --nerofs ./nerofs-server

Needs node, iproute2, util-linux, tcpdump and nfs-common, and console/backend with its dependencies installed.
"""
import argparse
import contextlib
import errno
import hashlib
import json
import os
from pathlib import Path
import random
import secrets
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
BRIDGE = 'njbr0'
HOSTS = {'server': '10.77.0.10', 'allowed': '10.77.0.11', 'other': '10.77.0.12'}
CONTROL = '10.77.0.1'
API = f'http://{CONTROL}:8081/api'
NFS_PORT, LAN_PORT, OTHER_PORT, PERSON_PORT = 2049, 12049, 9090, 22049
WRITE_BLOCKS = 64
FILE_BYTES = 64 * 1024 * 1024
SPEED_BYTES = 256 * 1024 * 1024
SPEED_SHARE = 0.1  # of the speed without the mesh; a shared machine is too noisy for a closer limit
PERSON = 4321  # the uid and gid of the person in the second server's configuration
USER = 1000  # owns the export: NeroFS maps root to nobody, so the files are written and read as this user
CUT_LIMIT = 5.0  # what NeroFS asks of the network, see docs/NERONET_INTEGRATION.md in its repository

failures = []


def check(name, ok, detail=''):
    print(f"{'ok  ' if ok else 'FAIL'}  {name}{f' ({detail})' if detail else ''}", flush=True)
    if not ok:
        failures.append(name)


def sh(*args, **kwargs):
    return subprocess.run([str(a) for a in args], check=True, **kwargs)


def netns(host):
    return f'nj-{host}'


def inside(host, *args):
    # nsenter, not `ip netns exec`: that one also makes a private mount namespace, and a mount would vanish with it.
    return ['nsenter', f'--net=/run/netns/{netns(host)}', *map(str, args)]


def as_user_command(*args):
    return ['setpriv', '--reuid', USER, '--regid', USER, '--clear-groups', *args]


def as_user(*args):
    return sh(*as_user_command(*args), capture_output=True, text=True).stdout


def until(condition, limit):
    start = time.monotonic()
    while time.monotonic() - start < limit:
        if condition():
            return time.monotonic() - start
        time.sleep(0.25)
    return None


class Lab:
    def __init__(self, options, work):
        self.options, self.work, self.processes, self.token = options, work, {}, None
        self.secrets = {
            'SOVEREIGN_ADMIN_PASS': secrets.token_hex(16),
            **{name: secrets.token_hex(32) for name in (
                'SOVEREIGN_JWT_SECRET', 'SOVEREIGN_REFRESH_SECRET', 'SOVEREIGN_AUDIT_HMAC_SECRET',
                'SOVEREIGN_SHRED_KEK_SECRET', 'SOVEREIGN_REGISTRATION_TOKEN')},
        }

    def start(self, name, command, **kwargs):
        with open(self.work / f'{name}.log', 'ab') as log:
            self.processes[name] = subprocess.Popen(
                [str(c) for c in command], stdout=log, stderr=subprocess.STDOUT, start_new_session=True, **kwargs)

    def kill(self, name):
        process = self.processes.pop(name)
        os.killpg(process.pid, signal.SIGKILL)
        process.wait()

    def stop(self, name):
        process = self.processes.pop(name)
        with contextlib.suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(10)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()

    def api(self, method, path, body=None):
        request = urllib.request.Request(
            API + path, method=method, data=None if body is None else json.dumps(body).encode(),
            headers={'Content-Type': 'application/json',
                     **({'Authorization': f'Bearer {self.token}'} if self.token else {})})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(request, timeout=15) as response:
                return json.loads(response.read() or b'null')
        except urllib.error.HTTPError as error:
            raise RuntimeError(f'{method} {path}: {error.code} {error.read()[:300]!r}') from error

    def healthy(self):
        try:
            self.api('GET', '/health')
            return True
        except (OSError, RuntimeError):
            return False

    # --- the network ---------------------------------------------------------------------------------------

    def network_up(self):
        sh('ip', 'link', 'add', BRIDGE, 'type', 'bridge')
        sh('ip', 'addr', 'add', f'{CONTROL}/24', 'dev', BRIDGE)
        sh('ip', 'link', 'set', BRIDGE, 'up')
        for index, (host, address) in enumerate(HOSTS.items()):
            sh('ip', 'netns', 'add', netns(host))
            sh('ip', 'link', 'add', f'njv{index}', 'type', 'veth', 'peer', 'name', 'eth0', 'netns', netns(host))
            sh('ip', 'link', 'set', f'njv{index}', 'master', BRIDGE, 'up')
            sh('ip', '-n', netns(host), 'addr', 'add', f'{address}/24', 'dev', 'eth0')
            sh('ip', '-n', netns(host), 'link', 'set', 'eth0', 'up')
            sh('ip', '-n', netns(host), 'link', 'set', 'lo', 'up')

    def network_down(self):
        # The links go first: a namespace is torn down in the background and would hold their names for a while.
        for index in range(len(HOSTS)):
            subprocess.run(['ip', 'link', 'del', f'njv{index}'], check=False)
        for host in HOSTS:
            subprocess.run(['ip', 'netns', 'del', netns(host)], check=False)
        subprocess.run(['ip', 'link', 'del', BRIDGE], check=False)

    def overlay(self, host):
        out = subprocess.run(['ip', '-n', netns(host), '-4', '-j', 'addr', 'show', 'dev', 'nero0'],
                             capture_output=True, text=True).stdout
        links = json.loads(out or '[]')
        return next((a['local'] for link in links for a in link.get('addr_info', [])), None)

    # --- the products --------------------------------------------------------------------------------------

    def control_plane_up(self):
        self.start('control-plane', ['node', 'server.js'], cwd=ROOT / 'console/backend', env={
            **os.environ, **self.secrets, 'NODE_ENV': 'production', 'PORT': '8081', 'HOST': CONTROL,
            'SOVEREIGN_MFA_MANDATORY': 'off', 'SOVEREIGN_DATA_DIR': str(self.work / 'data'),
            'SOVEREIGN_CONTRACT_SCHEMA_DIR': str(ROOT / 'api/contract/v4'), 'CORS_ORIGIN': f'http://{CONTROL}:8081'})
        if until(self.healthy, 60) is None:
            raise RuntimeError('the control plane did not answer within 60 s')
        self.token = self.api('POST', '/auth/login', {
            'username': 'admin', 'password': self.secrets['SOVEREIGN_ADMIN_PASS']})['token']

    def node_up(self, host, dataplane='tun', **settings):
        clean = {k: v for k, v in os.environ.items() if not k.lower().endswith('_proxy')}
        self.start(f'node-{host}', inside(
            host, self.options.node, '-control-url', f'http://{CONTROL}:8081', '-dataplane', dataplane,
            '-identity', self.work / f'{host}.key', '-whois-socket', self.work / f'{host}.sock'),
            # The bridge between the namespaces is the whole network of this test, so plain http is accepted here.
            env={**clean, **settings, 'SOVEREIGN_ALLOW_INSECURE_CONTROL': 'true', 'SOVEREIGN_REGISTRATION_TOKEN': self.secrets['SOVEREIGN_REGISTRATION_TOKEN']})

    def nodes_up(self):
        for host in HOSTS:
            self.node_up(host)
        if until(lambda: all(self.overlay(h) for h in HOSTS), 60) is None:
            raise RuntimeError('not every node got an overlay address within 60 s')
        self.address = {host: self.overlay(host) for host in HOSTS}
        nodes = self.api('GET', '/nodes')
        nodes = nodes['nodes'] if isinstance(nodes, dict) else nodes
        self.node_id = {h: next(n['id'] for n in nodes if n.get('overlay_ipv4') == a) for h, a in self.address.items()}

    def nerofs_up(self):
        store = self.work / 'nerofs'
        for name in ('journal', 'metadata', 'data', 'empty'):
            (store / name).mkdir(parents=True, mode=0o700)
        config = store / 'nerofs.toml'
        config.write_text(f'''config_version = 2
[[zone]]
name = "neronet"
trusted = true
cidrs = ["100.64.0.0/10"]
[[zone]]
name = "lan"
trusted = true
cidrs = ["10.77.0.0/24"]
[[listener]]
name = "nfs-mesh"
protocol = "nfs"
address = "{self.address['server']}"
port = {NFS_PORT}
zones = ["neronet"]
[[listener]]
name = "nfs-lan"
protocol = "nfs"
address = "{HOSTS['server']}"
port = {LAN_PORT}
zones = ["lan"]
[[dataset]]
name = "main"
journal_dir = "{store}/journal"
metadata_dir = "{store}/metadata"
data_dir = "{store}/data"
root_uid = {USER}
root_gid = {USER}
root_mode = "0755"
[[export]]
name = "files"
dataset = "main"
zones = ["neronet", "lan"]
''')
        sh(self.options.nerofs, 'check', '--config', config)
        self.nerofs_serve()
        self.start('other-service', inside(
            'server', sys.executable, '-m', 'http.server', OTHER_PORT, '--directory', store / 'empty'))
        if until(lambda: self.opens('server', NFS_PORT) and self.opens('server', OTHER_PORT), 30) is None:
            raise RuntimeError('nerofs-server did not listen within 30 s')

    def nerofs_serve(self):
        self.start('nerofs', inside('server', self.options.nerofs, 'serve', '--config', self.work / 'nerofs/nerofs.toml'))

    def person_nerofs_up(self, person):
        """A server that takes the identity from the node beside it and not from the client."""
        store = self.work / 'nerofs-person'
        for name in ('journal', 'metadata', 'data'):
            (store / name).mkdir(parents=True, mode=0o700)
        config = store / 'nerofs.toml'
        config.write_text(f'''config_version = 2
[[zone]]
name = "neronet"
trusted = true
cidrs = ["100.64.0.0/10"]
[neronet]
zone = "neronet"
socket = "{self.work}/server.sock"
interface = "nero0"
[[neronet.person]]
id = "{person}"
uid = {PERSON}
gid = {PERSON}
[[listener]]
name = "nfs-mesh"
protocol = "nfs"
address = "{self.address['server']}"
port = {PERSON_PORT}
zones = ["neronet"]
[[dataset]]
name = "main"
journal_dir = "{store}/journal"
metadata_dir = "{store}/metadata"
data_dir = "{store}/data"
root_uid = {PERSON}
root_gid = {PERSON}
root_mode = "0700"
[[export]]
name = "files"
dataset = "main"
zones = ["neronet"]
''')
        sh(self.options.nerofs, 'check', '--config', config)
        self.start('nerofs-person', inside('server', self.options.nerofs, 'serve', '--config', config))

    def answers(self, host, port):
        """Whether an NFS NULL call from `host` is answered: a refused device can connect, and is then hung up on."""
        return subprocess.run(inside(host, sys.executable, __file__, '--ask', self.address['server'], port),
                              capture_output=True).returncode == 0

    def who(self, host):
        """The device at `host`'s address, as a service beside the server's node is told; None if it is nobody."""
        with socket.socket(socket.AF_UNIX) as connection:
            connection.settimeout(5)
            connection.connect(str(self.work / 'server.sock'))
            connection.sendall(b'{"v":1,"cmd":"watch"}\n')
            table = json.loads(connection.makefile().readline())
        if table['stale']:
            raise RuntimeError('the node calls its table stale while the control plane is up')
        return next((d for d in table.get('devices', []) if self.address[host] in d['addresses']), None)

    # --- probes --------------------------------------------------------------------------------------------

    def opens(self, host, port, source=None):
        code = ('import socket,sys;s=socket.socket();s.settimeout(2);'
                'sys.argv[3] and s.bind((sys.argv[3],0));s.connect((sys.argv[1],int(sys.argv[2])))')
        return subprocess.run(inside(host, sys.executable, '-c', code, self.address['server'], port, source or ''),
                              capture_output=True).returncode == 0

    @contextlib.contextmanager
    def mounted(self, address, port, patience='soft,timeo=100,retrans=2'):
        target = self.work / 'mnt'
        target.mkdir(exist_ok=True)
        options = f'vers=3,proto=tcp,port={port},mountport={port},mountproto=tcp,nolock,{patience}'
        sh(*inside('allowed', 'mount', '-t', 'nfs', '-o', options, f'{address}:/files', target), timeout=60)
        try:
            yield target
        finally:
            sh('umount', target, timeout=60)

    @contextlib.contextmanager
    def captured(self, name):
        path = self.work / f'{name}.pcap'
        self.start('tcpdump', inside('server', 'tcpdump', '-i', 'eth0', '-s', '0', '-U', '-w', path, 'tcp or udp'))
        if until(path.exists, 10) is None:
            raise RuntimeError('tcpdump did not start')
        time.sleep(1)
        yield path
        time.sleep(1)
        self.stop('tcpdump')

    def last_answer(self, change, port=NFS_PORT):
        """Seconds after `change` at which a connection opened before it was last answered."""
        out = self.work / 'open-connection.txt'
        out.write_text('')
        self.start('open-connection', inside(
            'allowed', sys.executable, __file__, '--keep-asking', self.address['server'], port, out))
        if until(lambda: len(out.read_text().split()) >= 4, 15) is None:
            raise RuntimeError('the open connection got no answer before the change')
        start = time.time()
        change()
        new = until(lambda: not self.answers('allowed', port), CUT_LIMIT + 10)
        self.processes['open-connection'].wait(60)
        self.processes.pop('open-connection')
        return new, float(out.read_text().split()[-1]) - start


def connected(address, port, timeout):
    # From a reserved port, as NeroFS asks. The kernel's NFS client uses the same ones and holds some for a minute after
    # it is done with them.
    for source in random.sample(range(700, 1001), 301):
        connection = socket.socket()
        connection.settimeout(timeout)
        try:
            connection.bind(('', source))
            connection.connect((address, int(port)))
            return connection
        except OSError as error:
            connection.close()
            if error.errno not in (errno.EADDRINUSE, errno.EADDRNOTAVAIL):
                raise
    raise OSError(errno.EADDRINUSE, 'every reserved port is in use')


def null_call(connection, call):
    message = struct.pack('>10I', call, 0, 2, 100003, 3, 0, 0, 0, 0, 0)
    connection.sendall(struct.pack('>I', 0x80000000 | len(message)) + message)
    return bool(connection.recv(4096))


def ask(address, port):
    with contextlib.suppress(OSError):
        return null_call(connected(address, port, 2), 1)
    return False


def keep_asking(address, port, out):
    """Send an NFS NULL call every quarter second on one connection until 5 s pass without an answer, 45 s at most."""
    connection = connected(address, port, 5)
    end = time.time() + 45
    with open(out, 'a', encoding='ascii') as log, contextlib.suppress(OSError):
        for call in range(1, 1_000_000):
            if not null_call(connection, call) or time.time() > end:
                break
            print(time.time(), file=log, flush=True)
            time.sleep(0.25)


def slow_blocks():
    generator = random.Random(1)
    return [generator.randbytes(1 << 20) for _ in range(WRITE_BLOCKS)]


def write_slowly(path, out):
    """Write a known file over about ten seconds and note each block; fail unless all of it is durable at the end."""
    with open(path, 'wb') as stream, open(out, 'a', encoding='ascii') as log:
        for number, block in enumerate(slow_blocks()):
            stream.write(block)
            if number % 8 == 7:
                stream.flush()
                os.fsync(stream.fileno())
            print(number, file=log, flush=True)
            time.sleep(0.15)
        stream.flush()
        os.fsync(stream.fileno())


def contains(path, needle):
    tail = b''
    with open(path, 'rb') as stream:
        while block := stream.read(1 << 20):
            if needle in tail + block:
                return True
            tail = block[-len(needle):]
    return False


def test_files(lab):
    marker = b'joint-test-' + secrets.token_hex(16).encode()
    source = lab.work / 'source.bin'
    with open(source, 'wb') as stream:
        for _ in range(FILE_BYTES >> 20):
            stream.write(marker + os.urandom((1 << 20) - len(marker)))
    digest = hashlib.sha256(source.read_bytes()).hexdigest()

    with lab.captured('mesh') as mesh:
        with lab.mounted(lab.address['server'], NFS_PORT) as target:
            as_user('cp', source, target / 'copy.bin')
        # Mounted again, so the read comes from the server and not from the page cache.
        with lab.mounted(lab.address['server'], NFS_PORT) as target:
            read = as_user('sha256sum', target / 'copy.bin').split()[0]
    check('a file written through the mesh reads back identical', read == digest, f'{FILE_BYTES >> 20} MiB')
    check('the capture holds the whole transfer', mesh.stat().st_size > 2 * FILE_BYTES,
          f'{mesh.stat().st_size >> 20} MiB')
    check('the data does not cross the wire in the clear', not contains(mesh, marker))

    with lab.captured('lan') as lan, lab.mounted(HOSTS['server'], LAN_PORT) as target:
        as_user('sha256sum', target / 'copy.bin')
    check('the same capture shows the data on the plain listener', contains(lan, marker))
    for path in (mesh, lan):
        path.unlink()


def test_breaks(lab):
    """What a user of the mount sees is a pause: the kernel sends again what the server had not made durable."""
    def server_killed():
        lab.kill('nerofs')
        time.sleep(3)
        lab.nerofs_serve()

    def node_restarted():
        lab.stop('node-server')
        time.sleep(3)
        lab.node_up('server')

    # The user may have no way to this repository, for example when it is in somebody's home.
    script = lab.work / 'writer.py'
    script.write_bytes(Path(__file__).read_bytes())
    os.chmod(script, 0o644)
    for name, happens in (('nerofs-server is killed', server_killed), ("the server's node restarts", node_restarted)):
        copy = f'{happens.__name__}.bin'
        with lab.mounted(lab.address['server'], NFS_PORT, 'hard,timeo=30') as target:
            out = lab.work / 'written.txt'
            out.write_text('')
            os.chmod(out, 0o666)
            lab.start('writer', as_user_command(sys.executable, script, '--write-slowly', target / copy, out))
            if until(lambda: len(out.read_text().split()) >= WRITE_BLOCKS // 4, 30) is None:
                raise RuntimeError('the writer did not get going')
            happens()
            check(f'{name} in the middle of a file', len(out.read_text().split()) < WRITE_BLOCKS)
            start = time.time()
            finished = until(lambda: lab.processes['writer'].poll() is not None, 90)
            check(f'the writer goes on after {name}', finished is not None and lab.processes['writer'].returncode == 0,
                  f'{time.time() - start:.1f} s until the end of the file')
            if finished is None:
                lab.kill('writer')
                sh('umount', '-f', '-l', target, timeout=60)
                raise RuntimeError('the mount hangs')
            lab.processes.pop('writer')
        with lab.mounted(lab.address['server'], NFS_PORT) as target:
            read = as_user('sha256sum', target / copy).split()[0]
        check(f'and the file is whole after {name}', read == hashlib.sha256(b''.join(slow_blocks())).hexdigest())


def test_speed(lab):
    source = lab.work / 'speed.bin'
    with open(source, 'wb') as stream:
        for _ in range(SPEED_BYTES >> 20):
            stream.write(os.urandom(1 << 20))
    os.chmod(source, 0o644)
    rates = {}
    for way, address, port in (('beside', HOSTS['server'], LAN_PORT), ('mesh', lab.address['server'], NFS_PORT)):
        for verb in ('write', 'read'):
            # Mounted each time, so a read comes from the server and not from the page cache.
            with lab.mounted(address, port) as target:
                ends = (source, target / f'speed-{way}') if verb == 'write' else (target / f'speed-{way}', '/dev/null')
                start = time.time()
                as_user('dd', f'if={ends[0]}', f'of={ends[1]}', 'bs=1M', *(['conv=fsync'] if verb == 'write' else []))
                rates[way, verb] = SPEED_BYTES / (time.time() - start) / (1 << 20)
    for verb in ('write', 'read'):
        mesh, beside = rates['mesh', verb], rates['beside', verb]
        check(f'the mesh keeps a usable {verb} speed', mesh >= SPEED_SHARE * beside,
              f'{mesh:.0f} MiB/s, {beside:.0f} without the mesh, {100 * mesh / beside:.0f} %')
    source.unlink()


def test_policy(lab):
    server, allowed, other = (lab.address[h] for h in ('server', 'allowed', 'other'))
    everything = until(lambda: all(
        lab.opens(h, p) for h in ('allowed', 'other') for p in (NFS_PORT, OTHER_PORT)), 60)
    check('with no rule, both devices reach both ports', everything is not None)

    rule = lab.api('POST', '/acl/rules', {
        'source_cidr': f'{allowed}/32', 'destination_cidr': f'{server}/32', 'protocol': 'TCP',
        'port_start': NFS_PORT, 'port_end': NFS_PORT, 'action': 'ACCEPT', 'priority': 10,
        'description': 'files'})['rule']['id']
    waited = until(lambda: not lab.opens('other', NFS_PORT), CUT_LIMIT)
    check('a device with no rule cannot open the file port', waited is not None)
    # Each host fetches the new policy on its own, so the allowed one may need a moment longer.
    check('the allowed device reaches the file port',
          until(lambda: lab.opens('allowed', NFS_PORT), CUT_LIMIT) is not None)
    check('the allowed device reaches no other port', not lab.opens('allowed', OTHER_PORT))

    sh('ip', '-n', netns('other'), 'addr', 'add', f'{allowed}/32', 'dev', 'nero0')
    check('a device cannot send from the address of another', not lab.opens('other', NFS_PORT, source=allowed))
    sh('ip', '-n', netns('other'), 'addr', 'del', f'{allowed}/32', 'dev', 'nero0')

    for name, change, undo in (
            ('a rule change', lambda: lab.api('PUT', f'/acl/rules/{rule}', {'source_cidr': f'{other}/32'}),
             lambda: lab.api('PUT', f'/acl/rules/{rule}', {'source_cidr': f'{allowed}/32'})),
            ('a quarantine', lambda: lab.api('POST', f"/nodes/{lab.node_id['allowed']}/quarantine", {'reason': 'test'}),
             lambda: lab.api('POST', f"/nodes/{lab.node_id['allowed']}/unquarantine", {}))):
        new, last = lab.last_answer(change)
        check(f'{name} stops new connections', new is not None and new <= CUT_LIMIT, f'{new and round(new, 1)} s')
        check(f'{name} cuts an open connection', last <= CUT_LIMIT, f'{last:.1f} s')
        undo()
        back = until(lambda: lab.opens('allowed', NFS_PORT), 60)
        check(f'access returns after {name} is undone', back is not None, f'{back and round(back, 1)} s')


def test_person(lab):
    device = lab.who('allowed')
    check('the node knows the calling device', device is not None and device['node_id'] == lab.node_id['allowed'])
    check('a device nobody was named for has no person', device is not None and device['kind'] == 'none')

    person = lab.api('GET', '/auth/me')
    person = person.get('user', person)['id']
    path = f"/nodes/{lab.node_id['allowed']}/person"
    lab.api('PUT', path, {'user_id': person})
    named = until(lambda: lab.who('allowed').get('person_id') == person, CUT_LIMIT)
    check('the node learns the person', named is not None, f'{named and round(named, 1)} s')
    lab.api('PUT', path, {'user_id': None})
    gone = until(lambda: lab.who('allowed')['kind'] == 'none', CUT_LIMIT)
    check('and forgets them', gone is not None, f'{gone and round(gone, 1)} s')

    lab.api('POST', f"/nodes/{lab.node_id['allowed']}/quarantine", {'reason': 'test'})
    gone = until(lambda: lab.who('allowed') is None, CUT_LIMIT)
    check('a quarantined device is nobody', gone is not None, f'{gone and round(gone, 1)} s')
    lab.api('POST', f"/nodes/{lab.node_id['allowed']}/unquarantine", {})


def test_files_of_a_person(lab):
    lab.api('POST', '/acl/rules', {
        'source_cidr': '100.64.0.0/10', 'destination_cidr': f"{lab.address['server']}/32", 'protocol': 'TCP',
        'port_start': PERSON_PORT, 'port_end': PERSON_PORT, 'action': 'ACCEPT', 'priority': 10,
        'description': 'files of a person'})
    person = lab.api('GET', '/auth/me')
    person = person.get('user', person)['id']
    path = f"/nodes/{lab.node_id['allowed']}/person"
    lab.person_nerofs_up(person)
    if until(lambda: lab.opens('allowed', PERSON_PORT) and lab.opens('other', PERSON_PORT), 30) is None:
        raise RuntimeError('the second nerofs-server did not listen within 30 s')
    check('NeroFS refuses a device without a person', not lab.answers('allowed', PERSON_PORT))
    lab.api('PUT', path, {'user_id': person})
    waited = until(lambda: lab.answers('allowed', PERSON_PORT), CUT_LIMIT)
    check('NeroFS serves the device once it has one', waited is not None, f'{waited and round(waited, 1)} s')
    check('and still not the other device', not lab.answers('other', PERSON_PORT))

    if lab.options.kernel_client:
        with lab.mounted(lab.address['server'], PERSON_PORT) as target:
            # The directory is the person's alone (0700), and neither root nor this user has their uid.
            as_user('cp', '/etc/hostname', target / 'by-user')
            sh('cp', '/etc/hostname', target / 'by-root')
            owners = {(target / name).stat().st_uid for name in ('by-user', 'by-root')}
        check('every file belongs to the person, whoever the client says it is', owners == {PERSON}, f'{owners}')

    new, last = lab.last_answer(lambda: lab.api('PUT', path, {'user_id': None}), PERSON_PORT)
    check('NeroFS refuses the device when its person is taken back', new is not None and new <= CUT_LIMIT,
          f'{new and round(new, 1)} s')
    check('and closes its open connection', last <= CUT_LIMIT, f'{last:.1f} s')

    # A restarted node makes a new interface; the server beside it goes on without a restart.
    lab.api('PUT', path, {'user_id': person})
    lab.stop('node-server')
    check('nobody gets in while the server'"'"'s node is away', not lab.answers('allowed', PERSON_PORT))
    lab.node_up('server')
    back = until(lambda: lab.answers('allowed', PERSON_PORT), 60)
    check('and serves again when the node is back', back is not None, f'{back and round(back, 1)} s')


def main():
    parser = argparse.ArgumentParser(description='NeroNet and NeroFS joint test')
    parser.add_argument('--node', type=Path, required=True, help='sovereign-node binary')
    parser.add_argument('--nerofs', type=Path, required=True, help='nerofs-server binary')
    parser.add_argument('--no-kernel-client', dest='kernel_client', action='store_false',
                        help='leave out what needs the NFS client of the kernel, for a machine that has none')
    options = parser.parse_args()
    options.node, options.nerofs = options.node.resolve(), options.nerofs.resolve()
    if os.geteuid() != 0:
        sys.exit('run as root on a disposable machine: it creates interfaces, namespaces and mounts')
    for variable in ('DATABASE_URL', 'VALKEY_URL'):
        if variable not in os.environ:
            sys.exit(f'{variable} is not set')
    if any(Path('/run/netns', netns(h)).exists() for h in HOSTS) or any(
            Path('/sys/class/net', link).exists() for link in (BRIDGE, *(f'njv{i}' for i in range(len(HOSTS))))):
        sys.exit('interfaces of an earlier run are still there; remove them first')

    with tempfile.TemporaryDirectory(prefix='nerofs-joint-') as directory:
        os.chmod(directory, 0o711)  # the user above has to pass through to the mount
        lab = Lab(options, Path(directory))
        done = False
        try:
            lab.network_up()
            lab.control_plane_up()
            lab.nodes_up()
            lab.nerofs_up()
            if options.kernel_client:
                test_files(lab)
                test_breaks(lab)
                test_speed(lab)
            test_policy(lab)
            test_person(lab)
            test_files_of_a_person(lab)
            done = True
        finally:
            if not done or failures:
                for log in sorted(lab.work.glob('*.log')):
                    print(f'--- {log.name}\n' + '\n'.join(log.read_text(errors='replace').splitlines()[-40:]))
            for name in reversed(list(lab.processes)):
                lab.stop(name)
            lab.network_down()
    if failures:
        sys.exit(f'{len(failures)} failed: ' + '; '.join(failures))


if __name__ == '__main__':
    if len(sys.argv) == 5 and sys.argv[1] == '--keep-asking':
        keep_asking(*sys.argv[2:])
    elif len(sys.argv) == 4 and sys.argv[1] == '--write-slowly':
        write_slowly(*sys.argv[2:])
    elif len(sys.argv) == 4 and sys.argv[1] == '--ask':
        sys.exit(0 if ask(*sys.argv[2:]) else 1)
    else:
        main()

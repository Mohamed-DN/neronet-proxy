#!/usr/bin/env python3
"""Measure how well NeroNet connects two devices over a wide-area network made on this machine.

  svc ---- wan ---- router a ---- host a        svc: control plane and two relays, as in production
            |------ router a2 --- host a        a2: host a's second way out, for the roaming test
            |------ router b ---- host b

Every packet between two sites crosses `netlab impair`, a program that adds the delay, loss, rate and packet size
limit of each site's line, and counts what went where. The routers translate addresses as home routers, routers that
change ports, or carrier networks do. The products are the real ones: the console backend, sovereign-derp-relay and
sovereign-node with a kernel TUN.

  speed      TCP throughput, CPU cost, and file-server shaped calls, on several lines, next to the bare line
  paths      which pairs of routers let the devices talk directly, and after how long
  roaming    how long a call is cut when the device changes network, loses UDP, or sleeps
  cuts       how long after a line, or the relays, come back two devices on a relay talk again
  phone      how long a phone with the plain WireGuard app is cut when it, its gateway or the console goes and comes back
  relay      what one heavy sender does to everyone else on the relay
  mtu        whether transfers survive lines that carry smaller packets, with and without the ICMP message
  idle       what a connected device with nothing to do sends

Numbers are for comparing two builds on the same machine: every process shares its cores.

Run as root on a disposable machine with an empty database (see --help). Needs node, iproute2, nftables, conntrack,
iperf3, openssl, util-linux, miniupnpd, and console/backend with its dependencies installed.
"""
import argparse
import base64
import contextlib
from concurrent import futures
import json
import os
from pathlib import Path
import secrets
import signal
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
SVC, SITES = 1, {'a': 2, 'b': 3, 'a2': 4}
# The internet of the lab. A router program opens no port when its outside address is one of the ranges for laboratories, and
# a node does not believe such an address, so this is an ordinary one. Nothing leaves the namespaces.
NET = '11.18'
SVC_ADDRESS = f'{NET}.1.2'
CONTROL = f'https://{SVC_ADDRESS}'
RELAYS = {'relay-1': 8443, 'relay-2': 8444}
PORT = 7000
INSTANCE = 0  # --instance: several labs can run at once, except for speed and relay
TCP, UDP = 6, 17

# How a router changes the address of what leaves it.
NAT = {
    'public': None,
    'home': 'masquerade',                                # keeps the port when it is free
    'port-changing': 'udp sport 51820 masquerade to :41641',  # one other port for the node's socket
    'mapping': 'masquerade',                             # a home router that opens a port for a computer that asks
    'natpmp': 'masquerade',                              # the same, with NAT-PMP alone
    'upnp': 'masquerade',                                # the same, with UPnP alone
    'carrier': 'meta l4proto { tcp, udp } masquerade random,fully-random',         # a new random port for each destination
}
# What a router's miniupnpd answers to.
OPENS = {'mapping': ('yes', 'yes'), 'natpmp': ('no', 'yes'), 'upnp': ('yes', 'no')}


def sh(*args, **kwargs):
    return subprocess.run([str(a) for a in args], check=True, **kwargs)


def quiet(*args):
    return subprocess.run([str(a) for a in args], check=False, capture_output=True, text=True)


def ns(name):
    return f'nb{INSTANCE}-{name}'


def management(end):
    return f'169.254.{77 + INSTANCE}.{end}'


def ip(name, *args):
    sh('ip', '-n', ns(name), *args)


def inside(name, *args):
    return ['nsenter', f'--net=/run/netns/{ns(name)}', *map(str, args)]


def until(condition, limit, pause=0.1):
    start = time.monotonic()
    while time.monotonic() - start < limit:
        if condition():
            return time.monotonic() - start
        time.sleep(pause)
    return None


def rounded(value):
    if isinstance(value, dict):
        return {k: rounded(v) for k, v in value.items()}
    if isinstance(value, list):
        return [rounded(v) for v in value]
    return float(f'{value:.4g}') if isinstance(value, float) else value


class Lab:
    def __init__(self, options, work):
        self.options, self.work, self.processes = options, work, {}
        self.token, self.overlay, self.links = None, {}, {}
        self.clean = {k: v for k, v in os.environ.items() if not k.lower().endswith('_proxy')}
        self.secrets = {
            'SOVEREIGN_ADMIN_PASS': secrets.token_hex(16),
            **{name: secrets.token_hex(32) for name in (
                'SOVEREIGN_JWT_SECRET', 'SOVEREIGN_REFRESH_SECRET', 'SOVEREIGN_AUDIT_HMAC_SECRET',
                'SOVEREIGN_SHRED_KEK_SECRET', 'SOVEREIGN_REGISTRATION_TOKEN')},
        }

    # --- processes -----------------------------------------------------------------------------------------

    def start(self, name, command, **kwargs):
        with open(self.work / f'{name}.log', 'ab') as log:
            kwargs.setdefault('stdout', log)
            self.processes[name] = subprocess.Popen(
                [str(c) for c in command], stderr=log, start_new_session=True, **kwargs)
        return self.processes[name]

    def stop(self, name):
        process = self.processes.pop(name, None)
        if process is None:
            return
        for sign in (signal.SIGCONT, signal.SIGTERM):
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, sign)
        try:
            process.wait(10)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()

    def cpu(self, name):
        fields = Path(f'/proc/{self.processes[name].pid}/stat').read_text().rsplit(')', 1)[1].split()
        return (int(fields[11]) + int(fields[12])) / os.sysconf('SC_CLK_TCK')

    # --- the network ---------------------------------------------------------------------------------------

    def network_up(self):
        for name in ('wan', 'svc', 'a', 'b', 'ra', 'ra2', 'rb'):
            sh('ip', 'netns', 'add', ns(name))
            ip(name, 'link', 'set', 'lo', 'up')
            sh(*inside(name, 'sysctl', '-qw', 'net.ipv4.ip_forward=1', 'net.ipv4.conf.all.rp_filter=0',
                       'net.ipv4.conf.default.rp_filter=0'))
        # The control plane needs this machine's database, so svc also has a line to the outside of the lab.
        sh('ip', 'link', 'add', f'nb{INSTANCE}-mgmt', 'type', 'veth', 'peer', 'name', 'mgmt', 'netns', ns('svc'))
        sh('ip', 'addr', 'add', f'{management(1)}/30', 'dev', f'nb{INSTANCE}-mgmt')
        sh('ip', 'link', 'set', f'nb{INSTANCE}-mgmt', 'up')
        ip('svc', 'addr', 'add', f'{management(2)}/30', 'dev', 'mgmt')
        ip('svc', 'link', 'set', 'mgmt', 'up')

        wan = self.start('wan', inside('wan', self.options.netlab, 'impair', '-dev', 'wan0', '-seed', self.options.seed),
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
        if not json.loads(wan.stdout.readline() or '{}').get('ready'):
            raise RuntimeError('netlab impair did not start')
        ip('wan', 'link', 'set', 'wan0', 'up')
        ip('wan', 'route', 'add', 'default', 'dev', 'wan0', 'table', '100')
        for name, site in (('svc', SVC), ('ra', SITES['a']), ('ra2', SITES['a2']), ('rb', SITES['b'])):
            ip('wan', 'link', 'add', f'w{site}', 'type', 'veth', 'peer', 'name', 'uplink', 'netns', ns(name))
            ip('wan', 'addr', 'add', f'{NET}.{site}.1/30', 'dev', f'w{site}')
            ip('wan', 'link', 'set', f'w{site}', 'up')
            ip('wan', 'route', 'add', f'{NET}.{site}.0/24', 'via', f'{NET}.{site}.2')
            ip('wan', 'rule', 'add', 'iif', f'w{site}', 'lookup', '100')
            ip(name, 'addr', 'add', f'{NET}.{site}.2/30', 'dev', 'uplink')
            ip(name, 'link', 'set', 'uplink', 'up')
            ip(name, 'route', 'add', 'default', 'via', f'{NET}.{site}.1')
        for host, line in (('a', 'a'), ('a', 'a2'), ('b', 'b')):
            ip(host, 'link', 'add', f'line-{line}', 'type', 'veth', 'peer', 'name', 'lan', 'netns', ns(f'r{line}'))

    def network_down(self):
        subprocess.run(['ip', 'link', 'del', f'nb{INSTANCE}-mgmt'], check=False)
        for name in ('wan', 'svc', 'a', 'b', 'ra', 'ra2', 'rb'):
            subprocess.run(['ip', 'netns', 'del', ns(name)], check=False)

    def wan(self, **command):
        pipe = self.processes['wan']
        pipe.stdin.write(json.dumps(command) + '\n')
        return json.loads(pipe.stdout.readline())

    def line(self, site, **settings):
        """Set a site's line; what is not given goes back to a perfect one."""
        self.wan(links={str(SITES.get(site, SVC)): settings})

    def traffic(self):
        """Bytes between sites since the last call: {(from, to, protocol): (packets, bytes)}."""
        names = {SVC: 'svc', **{v: k for k, v in SITES.items()}}
        out = {}
        for key, count in self.wan(stats=True).items():
            path, protocol = key.split('/')
            source, target = path.split('>')
            out[names.get(int(source)), names.get(int(target)), int(protocol)] = (count['Packets'], count['Bytes'])
        return out

    def attach(self, line, kind):
        """Give a host's line the kind of router named, with fresh translations, and use it."""
        site, host, router = SITES[line], line[0], f'r{line}'
        gateway, address, bits = (f'{NET}.{site}.9', f'{NET}.{site}.10', 29) if NAT[kind] is None else (
            f'192.168.{site}.1', f'192.168.{site}.2', 24)
        for name, device, value in ((router, 'lan', gateway), (host, f'line-{line}', address)):
            ip(name, 'addr', 'flush', 'dev', device)
            ip(name, 'addr', 'add', f'{value}/{bits}', 'dev', device)
            ip(name, 'link', 'set', device, 'up')
        ip(host, 'route', 'replace', 'default', 'via', gateway)
        rules = 'flush ruleset\n'
        if NAT[kind]:
            rules += f'''
table ip nat {{
  chain outgoing {{
    type nat hook postrouting priority 100
    oifname "uplink" {NAT[kind]}
    oifname "uplink" masquerade
  }}
}}
table ip filter {{
  chain incoming {{
    type filter hook forward priority 0
    iifname "uplink" ct state new drop
  }}
  chain own {{
    type filter hook input priority 0
    iifname "uplink" ct state new drop
  }}
}}
'''
        self.stop(f'upnp-{line}')
        if kind in OPENS:
            # miniupnpd writes into these chains. The way in for what it opened comes before the drop above.
            rules = rules.replace('iifname "uplink" ct state new drop', 'iifname "uplink" ct status dnat accept\n    iifname "uplink" ct state new drop', 1)
            rules += '''
table inet filter {
  chain prerouting { type nat hook prerouting priority -100; jump prerouting_miniupnpd; }
  chain miniupnpd { }
  chain prerouting_miniupnpd { }
  chain postrouting_miniupnpd { }
}
'''
        sh(*inside(router, 'nft', '-f', '-'), input=rules, text=True)
        quiet(*inside(router, 'conntrack', '-F'))
        if kind in OPENS:
            upnp, natpmp = OPENS[kind]
            config = self.work / f'upnp-{line}.conf'
            config.write_text(f'''ext_ifname=uplink
listening_ip=lan
enable_upnp={upnp}
enable_pcp_pmp={natpmp}
secure_mode=yes
upnp_forward_chain=miniupnpd
upnp_nat_chain=prerouting_miniupnpd
upnp_nat_postrouting_chain=postrouting_miniupnpd
uuid=00000000-0000-4000-8000-00000000000{site}
allow 1024-65535 192.168.{site}.0/24 1024-65535
deny 0-65535 0.0.0.0/0 0-65535
''')
            self.start(f'upnp-{line}', inside(router, 'miniupnpd', '-d', '-f', config, '-P', self.work / f'upnp-{line}.pid'))

    def detach(self, line):
        ip(line[0], 'link', 'set', f'line-{line}', 'down')

    # --- the products --------------------------------------------------------------------------------------

    def certificate(self):
        sh('openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '2',
           '-subj', '/CN=net-bench', '-addext', f'subjectAltName=IP:{SVC_ADDRESS}',
           '-keyout', self.work / 'tls.key', '-out', self.work / 'tls.crt', capture_output=True)

    def api(self, method, path, body=None):
        request = urllib.request.Request(
            f'http://{management(1)}:8081/api{path}', method=method, data=None if body is None else json.dumps(body).encode(),
            headers={'Content-Type': 'application/json',
                     **({'Authorization': f'Bearer {self.token}'} if self.token else {})})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(request, timeout=15) as response:
                return json.loads(response.read() or b'null')
        except urllib.error.HTTPError as error:
            raise RuntimeError(f'{method} {path}: {error.code} {error.read()[:300]!r}') from error

    def tell(self, name, **command):
        pipe = self.processes[name]
        pipe.stdin.write(json.dumps(command) + '\n')
        return json.loads(pipe.stdout.readline())

    def healthy(self):
        try:
            self.api('GET', '/health')
            return True
        except (OSError, RuntimeError):
            return False

    def services_up(self):
        self.certificate()
        self.console_up()
        self.token = self.api('POST', '/auth/login', {
            'username': 'admin', 'password': self.secrets['SOVEREIGN_ADMIN_PASS']})['token']
        self.api('PUT', '/organizations/org-default/transports', {'allowed_transports': ['udp', 'derp']})
        for name, port in RELAYS.items():
            made = self.api('POST', '/transports/relays', {'relay_id': name, 'url': f'https://{SVC_ADDRESS}:{port}/derp'})
            credential = self.work / f'{name}.credential'
            credential.write_text(made['credential'])
            credential.chmod(0o600)
        self.relays_up()

    def console_up(self):
        self.start('control-plane', ['node', 'server.js'], cwd=ROOT / 'console/backend', env={
            **os.environ, **self.secrets, 'NODE_ENV': 'production', 'PORT': '8081', 'HOST': management(1),
            'SOVEREIGN_MFA_MANDATORY': 'off', 'SOVEREIGN_DATA_DIR': str(self.work / 'data'),
            'SOVEREIGN_TRANSPORT_CEILING': 'udp,derp', 'SOVEREIGN_CONTRACT_SCHEMA_DIR': str(ROOT / 'api/contract/v4'),
            'CORS_ORIGIN': CONTROL})
        if until(self.healthy, 60) is None:
            raise RuntimeError('the control plane did not answer within 60 s')
        self.start('tls', inside('svc', self.options.netlab, 'tls', '-listen', f'{SVC_ADDRESS}:443', '-to',
                                 f'{management(1)}:8081', '-cert', self.work / 'tls.crt', '-key', self.work / 'tls.key'))

    def relays_up(self):
        for name, port in RELAYS.items():
            credential = self.work / f'{name}.credential'
            self.start(name, inside(
                'svc', self.options.relay, '-listen-addr', f'{SVC_ADDRESS}:{port}', '-tls-cert', self.work / 'tls.crt',
                '-tls-key', self.work / 'tls.key', '-identity-file', self.work / f'{name}.identity',
                '-admission-url', f'{CONTROL}/v4/control/relay/admission', '-credential-file', credential,
                '-ca-file', self.work / 'tls.crt', '-refresh', '2s', *self.options.relay_flag), env=self.clean)

    def node_up(self, host, *flags):
        # A folder of its own: a node keeps its last map beside its key, and would start with the one of another.
        own = self.work / host
        own.mkdir(exist_ok=True)
        self.start(f'node-{host}', inside(
            host, self.options.node, '-control-url', CONTROL, '-control-ca', self.work / 'tls.crt', '-dataplane', 'tun',
            '-identity', own / 'node.key', *self.options.node_flag, *flags),
            env={**self.clean, 'SOVEREIGN_REGISTRATION_TOKEN': self.secrets['SOVEREIGN_REGISTRATION_TOKEN']})

    def nodes_up(self, *hosts):
        for host in hosts or ('a', 'b'):
            self.stop(f'node-{host}')
            self.node_up(host)
        for host in hosts or ('a', 'b'):
            if until(lambda: self.address(host), 40) is None:
                raise RuntimeError(f'host {host} got no overlay address within 40 s')
            self.overlay[host] = self.address(host)
            if f'server-{host}' not in self.processes:
                self.start(f'server-{host}', inside(host, self.options.netlab, 'serve', '-listen', f'0.0.0.0:{PORT}'))
                self.start(f'iperf-{host}', inside(host, 'env', 'LD_PRELOAD=libgcc_s.so.1', 'iperf3', '-s'))

    def ask_router(self, host):
        """Switch on in the console that the host's node asks its router for a port, where the product can."""
        for node in self.api('GET', '/nodes')['nodes']:
            if node['overlay_ipv4'] == self.overlay[host] and node.get('router_port'):
                self.api('PUT', f"/nodes/{node['id']}/router-port", {'on': True})

    def address(self, host):
        out = quiet('ip', '-n', ns(host), '-4', '-j', 'addr', 'show', 'dev', 'nero0').stdout
        with contextlib.suppress(ValueError):
            return next((a['local'] for link in json.loads(out) for a in link.get('addr_info', [])), None)
        return None

    def ping(self, source='a', target='b', wait=1):
        return quiet(*inside(source, 'ping', '-c1', f'-W{wait}', self.overlay[target])).returncode == 0

    def path(self, bytes_wanted=20000):
        """Where traffic between a and b goes now: 'direct', 'relay' or 'none'."""
        self.traffic()
        quiet(*inside('a', 'ping', '-q', '-i', '0.01', '-c', '40', '-s', '1000', '-W1', self.overlay['b']))
        seen = self.traffic()
        direct = sum(b for (s, t, p), (_, b) in seen.items() if p == UDP and 'svc' not in (s, t))
        relayed = sum(b for (s, t, p), (_, b) in seen.items() if p == TCP and 'svc' in (s, t))
        if max(direct, relayed) < bytes_wanted:
            return 'none'
        # Packets sent straight to a router that does not let them in count as direct here, so the relay's share decides.
        return 'relay' if relayed > bytes_wanted else 'direct'

    def on_path(self, load):
        """Run a load and add the share of its bytes that went through the relay."""
        self.traffic()
        result = load()
        seen = self.traffic()
        direct = sum(b for (s, t, p), (_, b) in seen.items() if 'svc' not in (s, t))
        relayed = sum(b for (s, t, p), (_, b) in seen.items() if t == 'svc')
        result['relayed_percent'] = 100 * relayed / max(direct + relayed, 1)
        return result

    # --- load ----------------------------------------------------------------------------------------------

    def iperf(self, target, *flags, seconds=4, source='a', nodes=('node-a', 'node-b')):
        before = sum(self.cpu(n) for n in nodes)
        run = quiet(*inside(source, 'timeout', seconds + 15, 'iperf3', '-c', target, '-t', seconds, '-O', 1, '-J', *flags))
        spent = sum(self.cpu(n) for n in nodes) - before
        with contextlib.suppress(ValueError, KeyError):
            end = json.loads(run.stdout)['end']
            total = end['sum_received']
            return {'mbit_per_s': total['bits_per_second'] / 1e6, 'retransmits': end['sum_sent'].get('retransmits'),
                    'cpu_s_per_GB': spent / max(total['bytes'] * (seconds + 1) / seconds / 1e9, 1e-9)}
        return {'mbit_per_s': 0.0, 'error': (run.stdout + run.stderr)[-200:]}

    def rpc(self, target, op, seconds=3, **flags):
        args = [f'-{k.replace("_", "-")}={v}' for k, v in flags.items()]
        run = quiet(*inside('a', 'timeout', seconds + 40, self.options.netlab, 'rpc', '-to', f'{target}:{PORT}', '-op', op,
                            '-for', f'{seconds}s', *args))
        return json.loads(run.stdout) if run.returncode == 0 else {'error': run.stderr[-200:]}

    def streams(self, target, **kwargs):
        """One and eight streams with the congestion control most systems use, and one with the kind phones use."""
        return {name: self.on_path(lambda flags=flags: self.iperf(target, *flags, **kwargs)) for name, flags in (
            ('tcp_1', ('-C', 'cubic')), ('tcp_8', ('-C', 'cubic', '-P', 8)), ('tcp_1_bbr', ('-C', 'bbr')))}

    def calls(self, target):
        """What an NFS client does: single small calls, many at once, and 1 MiB reads and writes, 16 in flight."""
        return {
            'meta_1': self.on_path(lambda: self.rpc(target, 'meta', 2)),
            'meta_64': self.on_path(lambda: self.rpc(target, 'meta', 2, in_flight=16, connections=4)),
            'read_1M': self.on_path(lambda: self.rpc(target, 'read', 4, in_flight=8, connections=2)),
            'write_1M': self.on_path(lambda: self.rpc(target, 'write', 4, in_flight=8, connections=2)),
        }

    @contextlib.contextmanager
    def watched(self, seconds):
        """Run a steady call from a to b; the list yielded holds (time, round trip or -1) once the block ends."""
        out = self.work / 'gap.txt'
        with open(out, 'w', encoding='ascii') as stream:
            self.start('gap', inside('a', self.options.netlab, 'gap', '-to', f"{self.overlay['b']}:{PORT}", '-every', '50ms',
                                     '-for', f'{seconds}s'), stdout=stream)
        samples = []
        yield samples
        self.processes['gap'].wait(seconds + 30)
        self.processes.pop('gap')
        samples += [tuple(map(float, row.split())) for row in out.read_text().splitlines()]


def outage(samples, since):
    """Seconds after `since` until calls are answered again for a full second."""
    after = [(t, r) for t, r in samples if t >= since]
    lost = [t for t, r in after if r < 0]
    if not lost:
        return 0.0
    for i, (at, _) in enumerate(after):
        window = after[i:i + 20]
        if at >= lost[0] and len(window) == 20 and all(r >= 0 for _, r in window):
            return at - since
    return None


# --- what is measured ------------------------------------------------------------------------------------------

LINES = {
    'lan': {},
    'fibre-20ms': {'delay_ms': 5, 'rate_mbit': 1000},
    'home-40ms-0.1%': {'delay_ms': 10, 'loss': 0.0005, 'rate_mbit': 200},
    'mobile-80ms-1%': {'delay_ms': 20, 'loss': 0.005, 'rate_mbit': 100},
}


def speed(lab):
    lab.attach('a', 'public')
    lab.attach('b', 'public')
    lab.nodes_up()
    if until(lambda: lab.ping(), 60) is None:
        raise RuntimeError('a and b never reached each other')
    until(lambda: lab.path() == 'direct', 30)
    bare = f"{NET}.{SITES['b']}.10"
    out = {}
    lab.line('svc', delay_ms=10)
    for name, line in LINES.items():
        for site in ('a', 'b'):
            lab.line(site, **line)
        row = {}
        for way, target in (('bare', bare), ('mesh', lab.overlay['b'])):
            row[way] = {**lab.streams(target), **lab.calls(target)}
        out[name] = row
        print(name, json.dumps(rounded(row)), flush=True)
    for site in ('a', 'b', 'svc'):
        lab.line(site)
    return out


def paths(lab):
    out = {}
    for site in ('a', 'b', 'svc'):
        lab.line(site, delay_ms=10)
    for left, right in lab.options.pairs or [
            ('public', 'public'), ('home', 'public'), ('carrier', 'public'), ('home', 'home'),
            ('port-changing', 'home'), ('port-changing', 'port-changing'), ('carrier', 'home'), ('carrier', 'mapping'), ('carrier', 'carrier')]:
        lab.stop('node-a')
        lab.stop('node-b')
        lab.attach('a', left)
        lab.attach('b', right)
        begun = time.monotonic()
        lab.nodes_up()
        for host, kind in (('a', left), ('b', right)):
            if kind in OPENS:
                lab.ask_router(host)
        reached = until(lambda: lab.ping(), 60)
        reached = reached and time.monotonic() - begun
        direct = until(lambda: lab.path() == 'direct', lab.options.direct_wait, 1)
        direct = direct and time.monotonic() - begun
        final = 'direct' if direct else lab.path()
        out[f'{left} - {right}'] = {'first_answer_s': reached, 'direct_s': direct, 'path': final}
        print(f'{left} - {right}', json.dumps(rounded(out[f'{left} - {right}'])), flush=True)
    for site in ('a', 'b', 'svc'):
        lab.line(site)
    return out


def roaming(lab):
    out = {}
    for site in ('a', 'b', 'a2', 'svc'):
        lab.line(site, delay_ms=10)

    def fresh(kind_a, kind_b):
        lab.stop('node-a')
        lab.stop('node-b')
        lab.detach('a2')
        lab.attach('a', kind_a)
        lab.attach('b', kind_b)
        lab.line('a', delay_ms=10)
        lab.nodes_up()
        if until(lambda: lab.ping(), 60) is None:
            raise RuntimeError(f'{kind_a} - {kind_b}: no connection to begin with')
        until(lambda: lab.path() == 'direct', 25, 1)
        return lab.path()

    def event(name, change, seconds=lab.options.roam_wait):
        before = lab.path()
        with lab.watched(seconds + 2) as samples:
            time.sleep(2)
            at = time.time()
            change()
        out[name] = {'path_before': before, 'cut_s': outage(samples, at), 'path_after': lab.path(),
                     'lost_percent': 100 * statistics.mean(r < 0 for t, r in samples if t >= at)}
        print(name, json.dumps(rounded(out[name])), flush=True)

    def move(old, new, kind):
        def change():
            lab.detach(old)
            lab.attach(new, kind)
        return change

    fresh('home', 'public')
    event('network change, peer public', move('a', 'a2', 'home'))
    fresh('home', 'home')
    event('network change, peer behind a router', move('a', 'a2', 'home'))
    fresh('home', 'public')
    event('UDP blocked', lambda: lab.line('a', delay_ms=10, block_udp=True))
    # The process stands still while the clock goes on, and its routers forget it: what sleep looks like from outside.
    fresh('home', 'home')

    def sleep():
        node = lab.processes['node-a']
        os.killpg(node.pid, signal.SIGSTOP)
        time.sleep(20)
        lab.detach('a')
        lab.attach('a2', 'home')
        time.sleep(1)
        os.killpg(node.pid, signal.SIGCONT)

    event('sleep of 21 s, then another network', sleep, 21 + lab.options.roam_wait)
    key = 'sleep of 21 s, then another network'
    if out[key]['cut_s'] is not None:
        out[key]['cut_after_waking_s'] = max(0.0, out[key]['cut_s'] - 21)
    for site in ('a', 'b', 'a2', 'svc'):
        lab.line(site)
    return out


def cuts(lab):
    """a talks to b through a relay. A line goes dead without a word, or the relays alone are off, and it comes back."""
    out = {}
    for site in ('a', 'b', 'svc'):
        lab.line(site, delay_ms=10)
    lab.attach('a', 'carrier')
    lab.attach('b', 'carrier')
    lab.nodes_up()

    def answers():
        return quiet(*inside('a', 'ping', '-c1', '-W0.4', lab.overlay['b'])).returncode == 0

    def relays_off():
        for name in RELAYS:
            os.killpg(lab.processes[name].pid, signal.SIGKILL)
            lab.stop(name)

    def dead(site):
        return lambda: lab.line(site, loss=1.0), lambda: lab.line(site, delay_ms=10)

    for name, (cut, back) in {'the line of the server': dead('svc'), 'the line of a device': dead('a'),
                              'the relays': (relays_off, lab.relays_up)}.items():
        for seconds in lab.options.cut_seconds:
            if until(answers, 60) is None:
                raise RuntimeError('a and b never reached each other')
            time.sleep(5)
            cut()
            end = time.monotonic() + seconds
            while time.monotonic() < end:
                answers()
                time.sleep(0.2)
            back()
            begun = time.monotonic()
            again = until(answers, 200)
            key = f'{name}, {seconds} s'
            out[key] = again and time.monotonic() - begun
            print(key, json.dumps(rounded(out[key])), flush=True)
    for site in ('a', 'b', 'svc'):
        lab.line(site)
    return out


def phone(lab):
    """A phone with the plain WireGuard app calls its gateway at home without a pause while something changes."""
    out = {}
    for site in ('a', 'a2', 'b', 'svc'):
        lab.line(site, delay_ms=10)
    for host in ('a', 'b'):
        lab.stop(f'node-{host}')
    lab.detach('a2')
    lab.attach('a', 'home')
    lab.attach('b', 'public')
    lab.nodes_up('b')
    gateway = next(n for n in lab.api('GET', '/nodes')['nodes'] if n['overlay_ipv4'] == lab.overlay['b'])
    endpoint = f"{NET}.{SITES['b']}.10:51820"
    lab.api('PUT', '/devices/gateway', {'node_id': gateway['id'], 'endpoint': endpoint})
    app = lab.start('phone', inside('a', lab.options.netlab, 'phone'), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    text=True, bufsize=1)
    psk = base64.b64encode(secrets.token_bytes(32)).decode()
    made = lab.api('POST', '/devices/profile', {
        'name': 'phone', 'public_key': json.loads(app.stdout.readline())['public_key'], 'preshared_key': psk})
    ip('a', 'addr', 'add', f"{made['overlay_ipv4']}/32", 'dev', 'phone0')
    ip('a', 'link', 'set', 'phone0', 'up')
    ip('a', 'route', 'add', '100.64.0.0/10', 'dev', 'phone0')
    lab.tell('phone', gateway=made['gateway']['public_key'], psk=psk, endpoint=endpoint)

    def event(name, change, seconds=25):
        if until(lambda: lab.ping(), 60) is None:
            raise RuntimeError(f'{name}: the phone does not reach its gateway')
        time.sleep(3)
        with lab.watched(seconds + 1) as samples:
            time.sleep(1)
            at = time.time()
            change()
        after = [(t, r) for t, r in samples if t >= at]
        run, longest = None, 0.0
        for t, r in after:
            run = None if r >= 0 else run or t
            longest = max(longest, t - run if run else 0)
        out[name] = {'cut_s': outage(samples, at), 'longest_silence_s': longest}
        print(name, json.dumps(rounded(out[name])), flush=True)

    def move(old, new, kind):
        def change():
            lab.detach(old)
            lab.attach(new, kind)
            lab.tell('phone', moved=True)
        return change

    def gateway_again():
        lab.stop('node-b')
        lab.node_up('b')

    event('from Wi-Fi to the mobile network', move('a', 'a2', 'carrier'))
    event('from the mobile network to Wi-Fi', move('a2', 'a', 'home'))
    event('the gateway starts again', gateway_again)
    # A power cut at home: the gateway is there before the console. The phone is connected when the console follows.
    lab.stop('tls')
    lab.stop('control-plane')
    gateway_again()
    if until(lambda: lab.ping(), 90) is None:
        raise RuntimeError('the gateway does not serve the phone without a console')
    event('the console comes back after the gateway', lab.console_up, 60)
    lab.stop('phone')
    return out


def relay(lab):
    """a and b talk through the relay only. A second pair of connections on the same hosts is the heavy sender."""
    for site in ('a', 'b'):
        lab.line(site, delay_ms=10, block_udp=True)
    lab.attach('a', 'home')
    lab.attach('b', 'home')
    lab.nodes_up()
    if until(lambda: lab.ping(), 60) is None:
        raise RuntimeError('no connection through the relay')
    target = lab.overlay['b']
    out = {'alone': {**lab.streams(target), **lab.calls(target)}}
    print('alone', json.dumps(rounded(out['alone'])), flush=True)
    run = lab.iperf(target, '-P', 8, nodes=('relay-1', 'relay-2'))
    out['tcp_8_relay_cpu_s_per_GB'] = run.get('cpu_s_per_GB')
    # A small call while a transfer fills the relay: how long the queues on the way are.
    with futures.ThreadPoolExecutor(1) as pool:
        transfer = pool.submit(lab.iperf, target, '-P', 4, '-C', 'cubic', seconds=8)
        time.sleep(3)
        out['small_calls_during_transfer'] = lab.rpc(target, 'meta', 4)
        transfer.result()
    print('during a transfer', json.dumps(rounded(out['small_calls_during_transfer'])), flush=True)
    for site in ('a', 'b'):
        lab.line(site)
    return out


def mtu(lab):
    lab.attach('a', 'public')
    lab.attach('b', 'public')
    out = {}
    for kind, extra in (('', {}), (' silent', {'silent_mtu': True}), (' no fragments', {'no_pieces': True})):
        for size in (1500, 1420, 1360, 1300):
            for site in ('a', 'b'):
                lab.line(site, delay_ms=5)
            lab.nodes_up()
            until(lambda: lab.ping(), 60)
            until(lambda: lab.path() == 'direct', 25, 1)
            lab.line('b', delay_ms=5, mtu=size, **extra)
            name = f'{size}{kind}'
            settle = lab.iperf(lab.overlay['b'], '-C', 'cubic', seconds=3)
            up = lab.iperf(lab.overlay['b'], '-C', 'cubic', seconds=3)
            out[name] = {'first_mbit_per_s': settle['mbit_per_s'], 'then_mbit_per_s': up['mbit_per_s'],
                         'path': lab.path()}
            print(name, json.dumps(rounded(out[name])), flush=True)
    for site in ('a', 'b'):
        lab.line(site)
    return out


def idle(lab):
    lab.attach('a', 'home')
    lab.attach('b', 'home')
    lab.nodes_up()
    until(lambda: lab.ping(), 60)
    time.sleep(35)
    seconds = 60
    lab.traffic()
    cpu = lab.cpu('node-a')
    time.sleep(seconds)
    seen = lab.traffic()
    mine = {k: v for k, v in seen.items() if 'a' in k[:2]}
    out = {
        'packets_per_minute': sum(p for p, _ in mine.values()) * 60 / seconds,
        'bytes_per_minute': sum(b for _, b in mine.values()) * 60 / seconds,
        'cpu_ms_per_minute': (lab.cpu('node-a') - cpu) * 1000 * 60 / seconds,
        'by_path': {f'{s}>{t} {"udp" if p == UDP else "tcp"}': list(v) for (s, t, p), v in sorted(mine.items(), key=str)},
    }
    print('idle', json.dumps(rounded(out)), flush=True)
    return out


SCENARIOS = {f.__name__: f for f in (speed, paths, roaming, cuts, phone, relay, mtu, idle)}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter,
                                     epilog='DATABASE_URL and VALKEY_URL name an empty PostgreSQL database and a Valkey.')
    parser.add_argument('--node', type=Path, required=True, help='sovereign-node binary')
    parser.add_argument('--relay', type=Path, required=True, help='sovereign-derp-relay binary')
    parser.add_argument('--netlab', type=Path, required=True, help='binary of scripts/dev/netlab')
    parser.add_argument('--out', type=Path, help='write the results here as JSON')
    parser.add_argument('--seed', type=int, default=1, help='seed of the packet losses')
    parser.add_argument('--direct-wait', type=int, default=45, help='seconds to wait for a direct path')
    parser.add_argument('--roam-wait', type=int, default=60, help='seconds to watch after a change of network')
    parser.add_argument('--cut-seconds', type=lambda v: [int(s) for s in v.split(',')], default=[20, 45, 90],
                        help='how long each cut lasts, as 20,45,90')
    parser.add_argument('--pairs', type=lambda v: [tuple(p.split('/')) for p in v.split(',')],
                        help='router pairs for paths, as home/carrier,home/home')
    parser.add_argument('--node-flag', action='append', default=[], help='extra flag for every node')
    parser.add_argument('--relay-flag', action='append', default=[], help='extra flag for every relay')
    parser.add_argument('--instance', type=int, default=0, help='number of this lab, to run several at once')
    parser.add_argument('--keep-logs', type=Path, help='copy the logs here')
    parser.add_argument('scenarios', nargs='*', help=f"any of {', '.join(SCENARIOS)}; all by default")
    options = parser.parse_args()
    global INSTANCE
    INSTANCE = options.instance
    unknown = set(options.scenarios) - set(SCENARIOS)
    if unknown:
        parser.error(f"unknown scenario: {', '.join(sorted(unknown))}")
    for name in ('node', 'relay', 'netlab'):
        setattr(options, name, getattr(options, name).resolve())
    if os.geteuid() != 0:
        sys.exit('run as root on a disposable machine: it creates interfaces and namespaces')
    for variable in ('DATABASE_URL', 'VALKEY_URL'):
        if variable not in os.environ:
            sys.exit(f'{variable} is not set')
    if Path('/run/netns', ns('wan')).exists():
        sys.exit('namespaces of an earlier run are still there; remove them first')

    results = {}
    with tempfile.TemporaryDirectory(prefix='net-bench-') as directory:
        lab = Lab(options, Path(directory))
        try:
            lab.network_up()
            lab.services_up()
            for name in options.scenarios or SCENARIOS:
                print(f'== {name}', flush=True)
                results[name] = SCENARIOS[name](lab)
        finally:
            for name in reversed(list(lab.processes)):
                lab.stop(name)
            if options.keep_logs:
                options.keep_logs.mkdir(parents=True, exist_ok=True)
                for log in lab.work.glob('*.log'):
                    (options.keep_logs / log.name).write_bytes(log.read_bytes())
            lab.network_down()
            if options.out:
                options.out.write_text(json.dumps(rounded(results), indent=1) + '\n')


if __name__ == '__main__':
    main()

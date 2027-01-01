#!/usr/bin/env python3
"""Five homes with the same addresses, whole and at once, from a phone with a store app (ADR 0061).

Builds a small Internet on this machine out of network namespaces: the control plane, and five homes, each behind a
router of its own that translates addresses. In every home the network is 192.168.7.0/24, the router is .1, a NAS is .60,
and the node, `sovereign-node -dataplane netstack` as a server installs it, is .2. The router of the first home leads one
UDP port to its node, which is the gateway of the phone. The phone holds a WireGuard profile as the console makes it, and
`neronet up`; no NeroNet node. A laptop is a node of its own.

  closed     before anybody is let in, nothing at any home answers
  five       the phone reads the right page at all five homes, over TCP and UDP, with the profile it had before
  not that   the node's own computer and everybody who is not on the list stay out
  names      the phone finds a thing by its name, and a service by its own (ADR 0062), at an address of its own (ADR
             0065): from when it may open it, until the service is removed
  one address  two services of the NAS of the first home answer the phone by a public name with the address at home, and
             the profile from before (ADR 0067). With that address in the profile, by the address too: away, in a foreign
             network with the same addresses, and at home with the tunnel and without
  filter     the gateway of the phone does not answer names on the lists the control plane fetched, or asks the filter of
             its home, and in both cases the public name of the NAS still leads there (ADR 0072)
  split      the gateway asks a resolver of its home for the names under one domain and for no other, tells the phone only of
             what it may open, and asks nobody else when that resolver is off (ADR 0105)
  laptop     a device with a node of its own reaches a home as well
  cut-off    an access taken away ends an open connection within CUT_LIMIT seconds, and only that one
  large      a UDP packet larger than the tunnel takes at once, as cameras send them, arrives whole both ways
  takeover   another device of the same home carries on when the first one is gone

Run as root on a disposable machine, with an empty database:

  DATABASE_URL=postgresql://... VALKEY_URL=redis://... \\
    scripts/dev/test-whole-networks.py --node ./sovereign-node --neronet ./neronet

Needs node, iproute2, util-linux and nftables, and console/backend with its dependencies installed.
"""
import argparse
import base64
import importlib.util
import json
import os
from pathlib import Path
import secrets
import socket
import struct
import subprocess
import sys
import tempfile
import time

spec = importlib.util.spec_from_file_location('joint', Path(__file__).with_name('test-nerofs-joint.py'))
joint = importlib.util.module_from_spec(spec)
spec.loader.exec_module(joint)
check, until, sh, CUT_LIMIT = joint.check, joint.until, joint.sh, joint.CUT_LIMIT

HOMES = [1, 2, 3, 4, 5]
NETWORK, ROUTER, NODE, SPARE, NAS = '192.168.7.0/24', '192.168.7.1', '192.168.7.2', '192.168.7.3', '192.168.7.60'
GATEWAY_PORT, WEB, UDP, OWN = 51820, 80, 5000, 9090
LISTS_PORT = 8088
TAKEOVER_LIMIT = 90
MESH_DNS = '100.100.100.100'

# A program that answers with the address of whoever calls.
CALLER = '''
import socket, sys
s = socket.create_server(('0.0.0.0', int(sys.argv[1])))
while True:
    c, who = s.accept()
    try:
        c.recv(1000)
        c.sendall(who[0].replace('.', '-').encode())
    except OSError:
        pass
    c.close()
'''

# What stands at home: a page and a UDP answer that say where they are.
THING = '''
import socket, sys, threading
name = sys.argv[1].encode()
def web(port):
    s = socket.create_server(('0.0.0.0', port))
    while True:
        c, _ = s.accept()
        threading.Thread(target=talk, args=(c,), daemon=True).start()
def talk(c):
    try:
        for line in c.makefile('rb'):
            c.sendall(name + b' ' + line)
    except OSError:
        pass
for port in map(int, sys.argv[2].split(',')):
    threading.Thread(target=web, args=(port,), daemon=True).start()
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
u.bind(('0.0.0.0', 5000))
while True:
    data, peer = u.recvfrom(65535)
    u.sendto(name + b' ' + data, peer)
'''

# The public DNS, where somebody gave the NAS a name of their own.
PUBLIC_DNS = '''
import socket, sys
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.bind((sys.argv[1], 53))
while True:
    q, peer = s.recvfrom(1500)
    s.sendto(q[:2] + b'\\x81\\x80' + q[4:6] + b'\\0\\1\\0\\0\\0\\0' + q[12:] + b'\\xc0\\x0c\\0\\1\\0\\1\\0\\0\\0\\x3c\\0\\4'
             + socket.inet_aton(sys.argv[2]), peer)
'''

# A filter that somebody has at home already: it knows the name of the NAS and says 0.0.0.0 for advertising.
HOME_FILTER = PUBLIC_DNS.replace('socket.inet_aton(sys.argv[2])', "(b'\\0' * 4 if b'\\3ads' in q else socket.inet_aton(sys.argv[2]))")

# The resolver of a home, which writes down what it is asked. Everything is the NAS, but for the router.
HOME_DNS = PUBLIC_DNS.replace('    s.sendto(', '''    print(q[12:-4], flush=True)
    s.sendto(''').replace('socket.inet_aton(sys.argv[2])', "socket.inet_aton(sys.argv[3] if b'router' in q else sys.argv[2])")

# One question from inside a namespace: the answer, or nothing.
ASK = '''
import socket, sys
host, port, kind = sys.argv[1], int(sys.argv[2]), sys.argv[3]
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM if kind == 'tcp' else socket.SOCK_DGRAM)
s.settimeout(int(sys.argv[5]))
try:
    s.connect((host, port))
    s.sendall(b'hello' + b'.' * int(sys.argv[4]) + b'\\n')
    said = s.recv(65535).decode().strip()
    print(said.rstrip('.') if said.count('.') == int(sys.argv[4]) else f'{len(said)} bytes')
except OSError:
    pass
'''

# A computer that goes to sleep, and gets up when its network card sees the packet for it.
ASLEEP = '''
import socket, subprocess, sys
card, address, router = bytes.fromhex(sys.argv[1].replace(':', '')), sys.argv[2], sys.argv[3]
s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(0x0800))
s.bind(('eth0', 0))
ip = lambda *a: subprocess.run(['ip', *a], check=True)
ip('addr', 'del', address, 'dev', 'eth0')
while b'\\xff' * 6 + card * 16 not in s.recv(2000):
    pass
ip('addr', 'add', address, 'dev', 'eth0')
ip('route', 'add', 'default', 'via', router)
'''

# A connection that says something every 0.2 s and prints the time of each answer.
TALK = '''
import socket, sys, time
s = socket.create_connection((sys.argv[1], 80), 5)
s.settimeout(3)
while True:
    s.sendall(b'still here\\n')
    if not s.recv(1500):
        break
    print(time.time(), flush=True)
    time.sleep(0.2)
'''


# One ping, by hand: not every machine has the program.
PING = '''
import os, select, socket, struct, sys, time
def total(b):
    s = sum(struct.unpack('>%dH' % (len(b) // 2), b))
    s = (s >> 16) + (s & 65535)
    return ~(s + (s >> 16)) & 65535
s = socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_ICMP)
data = struct.pack('>HH', os.getpid() & 65535, 1) + os.urandom(56)
s.sendto(struct.pack('>BBH', 8, 0, total(b'\\x08\\0\\0\\0' + data)) + data, (sys.argv[1], 0))
end = time.time() + 3
while select.select([s], [], [], max(0, end - time.time()))[0]:
    b, who = s.recvfrom(1500)
    if who[0] == sys.argv[1] and b[20] == 0 and b[24:] == data:
        print('answers')
        break
'''


# A printer: it says over IPP what it can do, and takes what is sent to it.
PRINTER = '''
import http.server, sys
said = lambda tag, name, value: bytes([tag, 0, len(name)]) + name + bytes([0, len(value)]) + value
ABLE = (b'\\2\\0\\0\\0\\0\\0\\0\\1\\1\\4' + said(0x41, b'printer-make-and-model', b'Acme Laser') + said(0x49, b'document-format-supported', b'image/urf')
        + said(0x44, b'urf-supported', b'V1.4') + said(0x44, b'', b'W8') + said(0x22, b'color-supported', b'\\1') + b'\\3')
class Printer(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        asked = self.rfile.read(int(self.headers['Content-Length']))
        self.send_response(200 if self.path == '/ipp/print' else 404)
        self.end_headers()
        self.wfile.write(b'printed' if asked == b'a page' else ABLE)
http.server.ThreadingHTTPServer((sys.argv[1], 631), Printer).serve_forever()
'''

# What a phone does to find a printer, and then to use it: PTR, SRV and TXT, the address, and one request.
FIND = '''
import json, socket, struct, sys, urllib.request
where, ending = sys.argv[1:]
def name_at(b, i):
    labels, end = [], None
    while b[i]:
        if b[i] >= 192:
            end, i = end or i + 2, struct.unpack('>H', b[i:i + 2])[0] & 16383
        else:
            labels.append(b[i + 1:i + 1 + b[i]].decode())
            i += 1 + b[i]
    return '.'.join(labels), end or i + 1
def ask(name, kind):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(3)
    s.sendto(b'nn\\1\\0\\0\\1\\0\\0\\0\\0\\0\\0' + b''.join(bytes([len(p)]) + p.encode() for p in name.split('.')) + struct.pack('>BHH', 0, kind, 1), (where, 53))
    b = s.recv(4096)
    i, out = name_at(b, 12)[1] + 4, []
    for _ in range(struct.unpack('>H', b[6:8])[0]):
        i = name_at(b, i)[1]
        size = struct.unpack('>H', b[i + 8:i + 10])[0]
        i += 10
        if kind == 12:
            out.append(name_at(b, i)[0])
        elif kind == 33:
            out.append((name_at(b, i + 6)[0], struct.unpack('>H', b[i + 4:i + 6])[0]))
        elif kind == 1:
            out.append(socket.inet_ntoa(b[i:i + 4]))
        else:
            at = i
            while at < i + size:
                out.append(b[at + 1:at + 1 + b[at]].decode())
                at += 1 + b[at]
        i += size
    return out
found = {}
if ask('lb._dns-sd._udp.' + ending, 12) == [ending]:
    for printer in ask('_universal._sub._ipp._tcp.' + ending, 12):
        (host, port), = ask(printer, 33)
        able = dict(t.split('=', 1) for t in ask(printer, 16))
        request = urllib.request.Request(f"http://{ask(host, 1)[0]}:{port}/{able['rp']}", b'a page', {'Host': host})
        found[printer] = [able['ty'], able['URF'], urllib.request.urlopen(request, timeout=5).read().decode()]
print(json.dumps(found))
'''


def inside(place, *args):
    # The nodes need their own /sys, as in the test of the bridge.
    return ['ip', 'netns', 'exec', joint.netns(place), *map(str, args)]


joint.inside = inside


def key_pair():
    run = subprocess.run
    private = run(['openssl', 'genpkey', '-algorithm', 'X25519', '-outform', 'DER'], check=True, capture_output=True).stdout
    public = run(['openssl', 'pkey', '-inform', 'DER', '-pubout', '-outform', 'DER'], input=private, check=True,
                 capture_output=True).stdout
    return base64.b64encode(private[-32:]).decode(), base64.b64encode(public[-32:]).decode()


class Lab(joint.Lab):
    def network_up(self):
        self.links = 0
        sh('ip', 'link', 'add', joint.BRIDGE, 'type', 'bridge')
        sh('ip', 'addr', 'add', f'{joint.CONTROL}/24', 'dev', joint.BRIDGE)
        sh('ip', 'link', 'set', joint.BRIDGE, 'up')
        self.places = []
        for place, address in (('phone', '10.77.0.90'), ('laptop', '10.77.0.91')):
            self.place(place)
            self.attach(place, 'eth0', f'{address}/24')
        for home in HOMES:
            router = f'router{home}'
            self.place(router)
            self.attach(router, 'wan', f'10.77.0.{10 + home}/24')
            sh(*inside(router, 'ip', 'link', 'add', 'lan', 'type', 'bridge'))
            sh(*inside(router, 'ip', 'addr', 'add', f'{ROUTER}/24', 'dev', 'lan'))
            sh(*inside(router, 'ip', 'link', 'set', 'lan', 'up'))
            for kind, address in (('node', NODE), ('spare', SPARE), ('nas', NAS)):
                self.place(f'{kind}{home}')
                self.links += 1
                port = f'p{self.links}'
                sh('ip', 'link', 'add', port, 'netns', joint.netns(router), 'type', 'veth', 'peer', 'name', 'eth0',
                   'netns', joint.netns(f'{kind}{home}'))
                sh(*inside(router, 'ip', 'link', 'set', port, 'master', 'lan', 'up'))
                self.address_of(f'{kind}{home}', 'eth0', f'{address}/24')
                sh(*inside(f'{kind}{home}', 'ip', 'route', 'add', 'default', 'via', ROUTER))
            sh(*inside(router, 'sysctl', '-qw', 'net.ipv4.ip_forward=1'))
            forward = (f'chain in {{ type nat hook prerouting priority -100; iifname "wan" udp dport {GATEWAY_PORT} '
                       f'dnat to {NODE}; }}' if home == 1 else '')
            sh(*inside(router, 'nft', '-f', '-'), text=True, input=f'''table ip home {{
                chain out {{ type nat hook postrouting priority 100; oifname "wan" masquerade; }}
                {forward}
                chain guard {{ type filter hook forward priority 0; policy drop;
                  iifname "lan" accept; ct state established,related accept; ct status dnat accept; }}
            }}''')

    def place(self, name):
        sh('ip', 'netns', 'add', joint.netns(name))
        self.places.append(name)
        sh(*inside(name, 'ip', 'link', 'set', 'lo', 'up'))
        # A new place lets nobody ping without being root in it. Linux systems and docker-compose.gateway.yml do.
        sh(*inside(name, 'sh', '-c', 'echo 0 0 > /proc/sys/net/ipv4/ping_group_range'))

    def address_of(self, place, link, address):
        sh(*inside(place, 'ip', 'addr', 'add', address, 'dev', link))
        sh(*inside(place, 'ip', 'link', 'set', link, 'up'))

    def attach(self, place, link, address):
        self.links += 1
        sh('ip', 'link', 'add', f'njv{self.links}', 'type', 'veth', 'peer', 'name', link, 'netns', joint.netns(place))
        sh('ip', 'link', 'set', f'njv{self.links}', 'master', joint.BRIDGE, 'up')
        self.address_of(place, link, address)

    def network_down(self):
        # The links go first, as in the joint test: a namespace is torn down in the background.
        for link in range(1, self.links + 1):
            subprocess.run(['ip', 'link', 'del', f'njv{link}'], check=False, stderr=subprocess.DEVNULL)
        for place in self.places:
            subprocess.run(['ip', 'netns', 'del', joint.netns(place)], check=False)
        subprocess.run(['ip', 'link', 'del', joint.BRIDGE], check=False)

    def nodes(self):
        found = self.api('GET', '/nodes')
        return found['nodes'] if isinstance(found, dict) else found

    def join(self, place, dataplane='netstack', **settings):
        """Starts a node and answers what the console says of it, once it is there."""
        known = {n['id'] for n in self.nodes()}
        self.node_up(place, dataplane, **settings)
        new = []
        if until(lambda: new.extend(n for n in self.nodes() if n['id'] not in known) or new, 60) is None:
            raise RuntimeError(f'{place} did not join within 60 s')
        return new[0]

    def homes_up(self):
        self.node = {}
        for home in HOMES:
            self.start(f'nas{home}', inside(f'nas{home}', sys.executable, '-c', THING, f'nas{home}', WEB))
            self.start(f'page{home}', inside(f'router{home}', sys.executable, '-c', THING, f'router{home}', WEB))
            # A program on the computer of the node itself, on every address it has.
            self.start(f'own{home}', inside(f'node{home}', sys.executable, '-c', THING, f'node{home}', OWN))
            self.node[home] = self.join(f'node{home}', **self.consent(), SOVEREIGN_EXIT_DNS=f'{joint.CONTROL}:53', SOVEREIGN_PUBLIC_ENDPOINT=(
                f'10.77.0.11:{GATEWAY_PORT}' if home == 1 else self.seen_at(home)))
        offered = [(n['lan_networks'], n['lan_whole']) for n in self.node.values()]
        check('each node finds the network it is in', offered == [([NETWORK], True)] * len(HOMES), offered)

    @staticmethod
    def consent():
        return {'SOVEREIGN_LAN_NETWORKS': 'auto', 'SOVEREIGN_LAN_WHOLE': 'true'}

    @staticmethod
    def seen_at(home):
        """What the relays would say of every device of a home: here there is none, and no real Internet."""
        return f'203.0.113.{home}:{GATEWAY_PORT}'

    def phone_up(self):
        self.api('PUT', '/devices/gateway', {
            'node_id': self.node[1]['id'], 'endpoint': f'10.77.0.11:{GATEWAY_PORT}', 'default': True})
        private, public = key_pair()
        shared = base64.b64encode(secrets.token_bytes(32)).decode()
        made = self.api('POST', '/devices/profile', {
            'name': 'phone', 'public_key': public, 'preshared_key': shared, 'access_method': 'wireguard'})
        self.phone, self.search = made['device_id'], made['search_domain']
        self.phone_address = made['overlay_ipv4']
        profile = self.work / 'phone.conf'
        profile.touch(0o600)
        # As console/frontend/src/devices/wgConfig.ts writes it, without the DNS line: the resolver of this machine is
        # not the phone's to change, and the names are asked for directly.
        profile.write_text(f'''[Interface]
PrivateKey = {private}
Address = {made['overlay_ipv4']}/32

[Peer]
PublicKey = {made['gateway']['public_key']}
PresharedKey = {shared}
AllowedIPs = {', '.join(a for a in made['allowed_ips'] if ':' not in a)}
Endpoint = {made['gateway']['endpoint']}
PersistentKeepalive = 25
''')
        self.profile = profile
        self.tunnel_up()

    def tunnel_up(self):
        self.start('phone', inside('phone', self.options.neronet, 'up', self.profile))

    def ask(self, place, address, port=WEB, kind='tcp', patience=3):
        return subprocess.run(inside(place, sys.executable, '-c', ASK, address, port, kind, 0, patience),
                              capture_output=True, text=True).stdout.strip()

    def pings(self, place, *addresses):
        asking = [subprocess.Popen(inside(place, sys.executable, '-c', PING, a), stdout=subprocess.PIPE, text=True) for a in addresses]
        return [a for a, p in zip(addresses, asking) if p.communicate()[0].strip() == 'answers']

    def everywhere(self, place, wanted, **how):
        """Asks all the addresses at once, as a person with five homes on the screen would."""
        asking = {address: subprocess.Popen(
            inside(place, sys.executable, '-c', ASK, address, how.get('port', WEB), how.get('kind', 'tcp'), how.get('more', 0), 3),
            stdout=subprocess.PIPE, text=True) for address in wanted}
        return {address: p.communicate()[0].strip() for address, p in asking.items()}


def there(address, last):
    return '.'.join([*address.split('/')[0].split('.')[:3], str(last)])


def look_up(lab, place, name):
    question = struct.pack('>HHHHHH', 7, 0x0100, 1, 0, 0, 0) + b''.join(
        bytes([len(p)]) + p.encode() for p in name.split('.')) + b'\0' + struct.pack('>HH', 1, 1)
    code = ('import socket,sys;s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(3);'
            's.sendto(bytes.fromhex(sys.argv[2]),(sys.argv[1],53));print(s.recv(1500).hex())')
    out = subprocess.run(inside(place, sys.executable, '-c', code, MESH_DNS, question.hex()), capture_output=True, text=True)
    answer = bytes.fromhex(out.stdout.strip())
    return socket.inet_ntoa(answer[-4:]) if answer[6:8] == b'\0\1' else None


def main(lab):
    lab.network_up()
    # The lists of names come from here and not from the Internet.
    os.environ['SOVEREIGN_NAME_LISTS'] = f'http://{joint.CONTROL}:{LISTS_PORT}'
    lab.control_plane_up()
    lab.homes_up()
    lab.phone_up()

    services = {}
    for home in HOMES:
        services[home] = lab.api('POST', '/services', {
            'node_id': lab.node[home]['id'], 'name': f'Casa {home}', 'kind': 'network', 'lan_network': NETWORK,
            'lan_names': [{'name': 'nas', 'host': NAS}], 'access': []})['service']
    nas = {there(services[h]['mapped_network'], 60): f'nas{h} hello' for h in HOMES}
    routers = {there(services[h]['mapped_network'], 1): f'router{h} hello' for h in HOMES}
    check('five equal networks have five ranges', len(nas) == len(HOMES), ', '.join(nas))

    gateway = lab.node[1]['overlay_ipv4']
    up = until(lambda: look_up_quiet(lab, 'phone', 'nowhere.invalid') is not False, 60)
    if up is None:
        raise RuntimeError('the phone does not reach its gateway')
    time.sleep(5)
    got = lab.everywhere('phone', nas)
    check('before anybody is let in, no home answers', not any(got.values()), got)
    check('not even a ping', not (got := lab.pings('phone', *nas)), got)

    for home in HOMES:
        lab.api('POST', f"/services/{services[home]['id']}/access", {'subject': 'device', 'id': lab.phone, 'minutes': None})
    # The profile is the one from before: nothing on the phone has changed.
    waited = until(lambda: lab.everywhere('phone', nas) == nas, 60)
    check('the phone reads the page of the NAS in all five homes at once', waited is not None,
          f'after {round(waited, 1)} s' if waited is not None else lab.everywhere('phone', nas))
    check('and the page of each router', (got := lab.everywhere('phone', routers)) == routers, got)
    check('and gets an answer over UDP', (got := lab.everywhere('phone', nas, port=UDP, kind='udp')) == nas, got)

    check('also to a large packet', (got := lab.everywhere('phone', nas, port=UDP, kind='udp', more=4000)) == nas, got)

    own = [there(services[h]['mapped_network'], 2) for h in HOMES]
    check('the NAS of each home answers a ping', (got := lab.pings('phone', *nas)) == list(nas), got)
    nobody = [there(services[h]['mapped_network'], 77) for h in HOMES]
    check('the computer of the node and an address of nobody do not', not (got := lab.pings('phone', *own, *nobody)), got)
    check('the program runs on the computer of the node', lab.ask('nas3', NODE, OWN) == 'node3 hello')
    got = lab.everywhere('phone', own, port=OWN)
    check('the computer of the node stays closed', not any(got.values()), got)
    check('a home is not open under its own addresses', lab.ask('phone', NAS) == '')

    name = f'nas.casa-3.{lab.search}'
    got = look_up_quiet(lab, 'phone', name)
    check(f'the phone finds {name}', got == there(services[3]['mapped_network'], 60), got)

    one_address(lab)

    laptop = lab.join('laptop', dataplane='tun')
    third = there(services[3]['mapped_network'], 60)
    if until(lambda: lab.ask('laptop', gateway, 1) is not None and joint_overlay(lab, 'laptop'), 30) is None:
        raise RuntimeError('the laptop has no address in the mesh')
    time.sleep(5)
    check('a device that is not on the list reaches no home', lab.ask('laptop', third) == '' and not lab.pings('laptop', third))
    lab.api('POST', f"/services/{services[3]['id']}/access", {'subject': 'device', 'id': laptop['id'], 'minutes': 60})
    waited = until(lambda: lab.ask('laptop', third) == 'nas3 hello', 60)
    check('once on the list it does, through its own node', waited is not None)
    check('and pings it', lab.pings('laptop', third) == [third])

    lab.start('files', inside('laptop', sys.executable, '-c', THING, 'laptop', OWN))
    service_names(lab, laptop)

    second, fourth = (there(services[h]['mapped_network'], 60) for h in (2, 4))
    for label, address in (('second', second), ('fourth', fourth)):
        lab.start(f'talk-{label}', inside('phone', sys.executable, '-c', TALK, address))

    def heard(label):
        # After the last answer the program says that it waited in vain.
        times = [line for line in (lab.work / f'talk-{label}.log').read_text().splitlines() if line[:1].isdigit()]
        return float(times[-1]) if times else 0

    if until(lambda: heard('second') and heard('fourth'), 15) is None:
        raise RuntimeError('the long connections did not start')
    access = next(s for s in lab.api('GET', '/services')['services'] if s['id'] == services[4]['id'])['access'][0]
    start = time.time()
    lab.api('DELETE', f"/services/{services[4]['id']}/access/{access['id']}")
    time.sleep(CUT_LIMIT + 3)
    cut, others = heard('fourth') - start, time.time() - heard('second')
    check('an access taken away ends the open connection', cut <= CUT_LIMIT, f'after {round(max(cut, 0), 1)} s')
    check('and no other', others < 2)
    check('and lets no new one in', lab.ask('phone', fourth) == '' and not lab.pings('phone', fourth))

    spare = lab.join('spare2', **lab.consent(), SOVEREIGN_PUBLIC_ENDPOINT=lab.seen_at(2))
    lab.api('POST', f"/services/{services[2]['id']}/devices", {'node_id': spare['id']})
    time.sleep(5)
    check('with two devices in one home the first carries on', lab.ask('phone', second) == 'nas2 hello')
    lab.kill('node-node2')
    waited = until(lambda: lab.ask('phone', second) == 'nas2 hello', TAKEOVER_LIMIT)
    check('the other device takes over when the first is gone', waited is not None,
          f'after {round(waited)} s' if waited is not None else '')
    first = there(services[1]['mapped_network'], 60)
    check('and the other homes never noticed', lab.ask('phone', first) == 'nas1 hello')


def one_address(lab):
    """The NAS of the first home at its own address, wherever the phone is."""
    lab.start('dns', [sys.executable, '-c', PUBLIC_DNS, joint.CONTROL, NAS])
    thing = {'name': 'NAS', 'kind': 'web', 'lan_host': NAS, 'lan_port': WEB}
    made = lab.api('POST', '/services', {**thing, 'node_id': lab.node[1]['id'], 'access': [
        {'subject': 'device', 'id': lab.phone, 'minutes': None}]})['service']
    gateway, name = lab.node[1]['overlay_ipv4'], 'nas.example.org'
    until(lambda: lab.ask('phone', gateway, made['port']) == 'nas1 hello', 60)
    check('a public name is what the DNS says until somebody turns the service on', look_up_quiet(lab, 'phone', name) == NAS)
    lab.api('PUT', f"/services/{made['id']}", {'home_address': True})
    at = lambda: look_up_quiet(lab, 'phone', name) or ''
    until(lambda: at().startswith('100.127.'), 60)
    check('then it leads to the service, with the profile from before', lab.ask('phone', at()) == 'nas1 hello', at())
    names_filtered(lab, at)
    lab.start('second', inside('nas1', sys.executable, '-c', CALLER, WEB + 1))
    second = lab.api('POST', '/services', {**thing, 'name': 'Second', 'lan_port': WEB + 1, 'home_address': True,
                                           'node_id': lab.node[1]['id'], 'access': []})['service']
    time.sleep(5)
    check('another service there is closed to who may not open it', lab.ask('phone', at(), WEB + 1) == '')
    access = lab.api('POST', f"/services/{second['id']}/access", {'subject': 'device', 'id': lab.phone, 'minutes': None})
    waited = until(lambda: lab.ask('phone', at(), WEB + 1), 60)
    check('and open by the same name once they may', waited is not None and lab.ask('phone', at()) == 'nas1 hello')
    lab.api('DELETE', f"/services/{second['id']}/access/{access['access']['id']}")
    check('and closed again', until(lambda: lab.ask('phone', at(), WEB + 1) == '', 30) is not None)
    lab.api('PUT', f"/services/{made['id']}", {'home_address': False})

    # What a person who wants the address itself does once in the app.
    lab.stop('phone')
    lab.profile.write_text(lab.profile.read_text().replace('AllowedIPs = ', f'AllowedIPs = {NAS}/32, {ROUTER}/32, '))
    lab.tunnel_up()
    until(lambda: lab.ask('phone', gateway, made['port']) == 'nas1 hello', 60)
    closed = until(lambda: lab.ask('phone', NAS) == '' and at() == NAS, 60)
    check('turned off again, neither the address nor the name leads there', closed is not None, f'after {closed or 0:.0f} s')
    lab.api('PUT', f"/services/{made['id']}", {'home_address': True})
    waited = until(lambda: lab.ask('phone', NAS) == 'nas1 hello', 60)
    check('then the NAS answers the phone at the address it has at home', waited is not None)
    check('and at the one of the device, as before', lab.ask('phone', gateway, made['port']) == 'nas1 hello')
    check('nothing else there answers', not lab.ask('phone', NAS, UDP, 'udp') and not lab.ask('phone', ROUTER))
    got = lab.pings('phone', NAS, at(), ROUTER)
    check('it answers a ping there and by its name, and nothing else does', got == [NAS, at()], got)

    lab.place('stranger')
    for place, address in (('phone', '192.168.7.77'), ('stranger', NAS)):
        lab.links += 1
        link = f'njv{lab.links}'
        sh('ip', 'link', 'add', link, 'type', 'veth', 'peer', 'name', 'wifi', 'netns', joint.netns(place))
        if place == 'phone':
            sh('ip', 'link', 'add', 'njwifi', 'type', 'bridge')
            sh('ip', 'link', 'set', 'njwifi', 'up')
        sh('ip', 'link', 'set', link, 'master', 'njwifi', 'up')
        lab.address_of(place, 'wifi', f'{address}/24')
    lab.start('stranger', inside('stranger', sys.executable, '-c', THING, 'stranger', WEB))
    until(lambda: lab.ask('stranger', NAS) == 'stranger hello', 10)
    got = lab.ask('phone', NAS)
    check('in a foreign network with the same addresses it is still the NAS at home', got == 'nas1 hello', got)
    sh('ip', 'link', 'del', 'njwifi')
    sh(*inside('phone', 'ip', 'link', 'del', 'wifi'))

    lab.links += 1
    sh('ip', 'link', 'add', f'p{lab.links}', 'netns', joint.netns('router1'), 'type', 'veth', 'peer', 'name', 'wifi',
       'netns', joint.netns('phone'))
    sh(*inside('router1', 'ip', 'link', 'set', f'p{lab.links}', 'master', 'lan', 'up'))
    lab.address_of('phone', 'wifi', '192.168.7.77/24')
    got = lab.ask('phone', NAS)
    check('at home with the tunnel left on it answers too', got == 'nas1 hello', got)
    lab.stop('phone')
    got = until(lambda: lab.ask('phone', NAS) == 'nas1 hello', 10)
    check('and at home without the tunnel, straight', got is not None and not lab.ask('phone', gateway, made['port']))
    sh(*inside('phone', 'ip', 'link', 'del', 'wifi'))
    lab.tunnel_up()
    waited = until(lambda: lab.ask('phone', NAS) == 'nas1 hello', 60)
    check('and away again, with nothing touched but the tunnel', waited is not None)
    lab.api('DELETE', f"/services/{made['id']}")
    check('the address closes with the service', until(lambda: lab.ask('phone', NAS) == '', 30) is not None)
    printed(lab)
    woken(lab)


def printed(lab):
    """A printer at home that the phone finds by itself, as it would at home (ADR 0110)."""
    def finds():
        ran = subprocess.run(inside('phone', sys.executable, '-c', FIND, '100.100.100.100', lab.search), capture_output=True, text=True)
        return json.loads(ran.stdout) if ran.returncode == 0 else ran.stderr
    lab.start('printer', inside('nas1', sys.executable, '-c', PRINTER, NAS))
    made = lab.api('POST', '/services', {'name': 'Study printer', 'kind': 'other', 'lan_host': NAS, 'lan_port': 631,
                                         'node_id': lab.node[1]['id'], 'access': []})['service']
    time.sleep(10)
    check('a printer is not told to who may not open it', (got := finds()) == {}, got)
    lab.api('POST', f"/services/{made['id']}/access", {'subject': 'device', 'id': lab.phone, 'minutes': None})
    want = {f'study-printer._ipp._tcp.{lab.search}': ['Acme Laser', 'V1.4,W8', 'printed']}
    waited = until(lambda: finds() == want, 120)
    check('once it may, the phone finds the printer by itself and prints', waited is not None, finds())
    lab.stop('printer')
    lab.api('DELETE', f"/services/{made['id']}")
    check('and it is gone with the service', until(lambda: finds() == {}, 30) is not None, finds())


def woken(lab):
    """The NAS sleeps, and one connection from the phone is all it takes (ADR 0073)."""
    made = lab.api('POST', '/services', {
        'name': 'Sleeper', 'kind': 'web', 'lan_host': NAS, 'lan_port': WEB, 'wake': True, 'node_id': lab.node[1]['id'],
        'access': [{'subject': 'device', 'id': lab.phone, 'minutes': None}]})['service']
    gateway, port = lab.node[1]['overlay_ipv4'], made['port']
    state = lambda: next(s for s in lab.api('GET', '/services')['services'] if s['id'] == made['id'])['wake']
    check('a service made anew at the port of one that is gone opens within minutes',
          until(lambda: lab.ask('phone', gateway, port) == 'nas1 hello', 90) is not None)
    check('the node learns by itself how to wake a computer that is on', until(lambda: state() == 'ready', 60) is not None, state())
    card = json.loads(subprocess.run(inside('nas1', 'ip', '-j', 'link', 'show', 'eth0'), capture_output=True, text=True).stdout)
    # Asleep it has no address and answers nobody, not even who asks for its card.
    lab.start('asleep', inside('nas1', sys.executable, '-c', ASLEEP, card[0]['address'], f'{NAS}/24', ROUTER))
    gone = until(lambda: not there_at_home(lab), 20)
    lab.api('PUT', f"/services/{made['id']}", {'wake': False})
    time.sleep(5)
    check('it sleeps, and stays asleep while nobody wants it woken', gone is not None and lab.ask('phone', gateway, port) == ''
          and not there_at_home(lab))
    lab.api('PUT', f"/services/{made['id']}", {'wake': True})
    until(lambda: state() == 'ready', 60)
    got = why(lab, made)
    check('asking why it does not open says so and wakes nothing', got[2] == 'silent' and not there_at_home(lab), got)
    begun = time.time()
    got = lab.ask('phone', gateway, port, patience=60)
    check('one connection from the phone wakes it and gets its answer', got == 'nas1 hello', f'{got!r} after {time.time() - begun:.0f} s')
    lab.api('DELETE', f"/services/{made['id']}")


def there_at_home(lab):
    return lab.ask('router1', NAS) == 'nas1 hello'


def names_filtered(lab, at):
    """The gateway of the phone filters names, and the name of the NAS, which `at` asks for, goes on leading there."""
    lists = lab.work / 'lists'
    lists.mkdir()
    for file, name in (('light', 'ads.example.org'), ('tif.medium', 'danger.example.org')):
        fill = ''.join(f'{file}{n}.example.net\n' for n in range(1500))
        (lists / f'{file}-onlydomains.txt').write_text(f'# A list\n{name}\n{fill}')
    lab.start('lists', [sys.executable, '-m', 'http.server', '--bind', joint.CONTROL, '--directory', lists, LISTS_PORT])
    gateway = lab.node[1]['id']
    device = lambda: next(d for d in lab.api('GET', '/name-filter')['devices'] if d['id'] == gateway)
    asks = lambda name: look_up_quiet(lab, 'phone', name)
    mine = f'/name-filter/devices/{gateway}'
    check('a name of advertising is answered until somebody turns the filter on', bool(asks('x.ads.example.org')))
    lab.api('PUT', mine, {'mode': 'lists'})
    waited = until(lambda: asks('x.ads.example.org') is None and asks('danger.example.org') is None, 60)
    check('then neither advertising nor a dangerous site is', waited is not None,
          f'after {round(waited)} s' if waited is not None else device())
    check('any other name is', bool(asks('www.example.org')))
    check('and the public name of the NAS still leads there', at().startswith('100.127.'), at())
    until(lambda: device()['state'] == 'on', 40)
    check('the device says how many names it has', device()['entries'] == 3002, device())
    lab.api('PUT', '/name-filter', {'exceptions': ['x.ads.example.org']})
    check('an exception is answered again', until(lambda: asks('x.ads.example.org'), 60) is not None)
    check('and nothing beside it', asks('ads.example.org') is None)

    lab.start('filter', inside('nas1', sys.executable, '-c', HOME_FILTER, NAS, NAS))
    lab.api('PUT', mine, {'mode': 'own', 'resolver': NAS})
    waited = until(lambda: asks('ads.example.org') == '0.0.0.0', 60)
    check('the filter of the home is asked instead, and what it says holds', waited is not None, asks('ads.example.org'))
    check('NeroNet closes nothing beside it', bool(asks('danger.example.org')))
    check('and the public name of the NAS still leads there', at().startswith('100.127.'), at())
    lab.stop('filter')
    got = until(lambda: asks('www.example.org'), 15)
    check('when it is off, names are answered all the same', got is not None)
    check('and the console says so', until(lambda: device()['state'] == 'silent', 90) is not None, device())
    lab.api('PUT', mine, {'mode': 'none'})
    names_split(lab, gateway, asks)


def names_split(lab, gateway, asks):
    """Only the names under one domain go to the resolver of the home."""
    device = lambda: next(d for d in lab.api('GET', '/split-dns')['devices'] if d['id'] == gateway)
    mine = f'/split-dns/devices/{gateway}'
    lab.start('home-dns', inside('nas1', sys.executable, '-c', HOME_DNS, NAS, NAS, ROUTER))
    heard = lambda: (lab.work / 'home-dns.log').read_text()
    leads = lambda name: (asks(name) or '').startswith('100.127.')
    check('the public DNS answers a name of the home until somebody chooses the domain', leads('router.home.example.org'))
    lab.api('PUT', mine, {'domains': ['home.example.org'], 'resolver': NAS})
    waited = until(lambda: asks('router.home.example.org') is None and 'router' in heard(), 60)
    check('then the home is asked, and a thing that the phone may not open has no name', waited is not None, heard())
    check('a service has one, and it leads there', leads('nas.home.example.org') and 'nas' in heard(), heard())
    check('any other name goes where it went', leads('www.example.org') and 'www' not in heard(), heard())
    check('the console says that it works', until(lambda: device()['state'] == 'on', 90) is not None, device())
    lab.stop('home-dns')
    check('when it is off, nobody else is asked for a name of the home', look_up_quiet(lab, 'phone', 'nas.home.example.org') is None)
    check('and every other name is answered', bool(asks('www.example.org')))
    check('and the console says so', until(lambda: device()['state'] == 'silent', 90) is not None, device())
    lab.api('PUT', mine, {'domains': []})


def why(lab, service):
    """What whoever cannot open a service is told of its program (ADR 0079)."""
    admin = next(u['id'] for u in lab.api('GET', '/users')['users'] if u['username'] == 'admin')
    path = f"/services/{service['id']}"
    own = lab.api('POST', f'{path}/access', {'subject': 'user', 'id': admin, 'minutes': 15})['access']['id']
    found = lab.api('POST', f'{path}/checks')
    asked = found['program']
    begun = time.time()
    until(lambda: (found.update(lab.api('GET', f"{path}/checks/{found['id']}")), found['program'] != 'asked')[1], 30)
    lab.api('DELETE', f'{path}/access/{own}')
    return asked, found['computer']['on'], found['program'], round(time.time() - begun)


def service_names(lab, node):
    """Two services on one device, of which the phone may open one."""
    files, other = (lab.api('POST', '/services', {
        'node_id': node['id'], 'name': name, 'kind': 'other', 'protocol': 'TCP', 'port': port, 'access': []})['service']
        for name, port in (('Nero Files', OWN), ('Not for the phone', OWN + 1)))
    name = f'nero-files.{lab.search}'
    time.sleep(5)
    check('the name of a service is unknown to who may not open it', look_up_quiet(lab, 'phone', name) is None)
    lab.api('POST', f"/services/{files['id']}/access", {'subject': 'device', 'id': lab.phone, 'minutes': None})
    at = lambda: look_up_quiet(lab, 'phone', name) or ''
    waited = until(lambda: at().startswith('100.127.'), 60)
    check(f'once it may, {name} leads to an address of its own (ADR 0065)', waited is not None, at())
    address = at()
    check('which opens it', (got := lab.ask('phone', address, OWN)) == 'laptop hello', got)
    check('the computer says that the program of a service answers', (got := why(lab, files))[:3] == ('asked', True, 'answers'), got)
    check('and that another has stopped', (got := why(lab, other))[:3] == ('asked', True, 'silent'), got)
    lab.start('caller', inside('laptop', sys.executable, '-c', CALLER, OWN + 1))
    lab.api('POST', f"/services/{other['id']}/access", {'subject': 'device', 'id': lab.phone, 'minutes': None})
    second = f"{other['dns_label']}.{lab.search}"
    until(lambda: (look_up_quiet(lab, 'phone', second) or '').startswith('100.127.'), 60)
    got = lab.ask('phone', look_up_quiet(lab, 'phone', second), OWN + 1)
    check('a program sees which device calls it there', got == lab.phone_address.replace('.', '-'), got)
    check('one service does not answer at the address of another', lab.ask('phone', address, OWN + 1) == '')
    grant = next(s for s in lab.api('GET', '/services')['services'] if s['id'] == other['id'])['access'][0]
    lab.api('DELETE', f"/services/{other['id']}/access/{grant['id']}")
    until(lambda: look_up_quiet(lab, 'phone', second) is None, 60)
    got = look_up_quiet(lab, 'phone', f"{other['dns_label']}.{lab.search}")
    check('and not the other service of that device', got is None, got)
    lab.api('DELETE', f"/services/{files['id']}")
    check('the name goes with the service', until(lambda: look_up_quiet(lab, 'phone', name) is None, 60) is not None)
    check('and so does its address', lab.ask('phone', address, OWN) == '')
    lab.api('DELETE', f"/services/{other['id']}")


def joint_overlay(lab, place):
    return joint.Lab.overlay(lab, place)


def look_up_quiet(lab, place, name):
    """The address, None for no such name, False when nobody answered."""
    try:
        return look_up(lab, place, name)
    except (ValueError, IndexError):
        return False


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--node', type=Path, required=True)
    parser.add_argument('--neronet', type=Path, required=True)
    options = parser.parse_args()
    options.node, options.neronet = options.node.resolve(), options.neronet.resolve()
    if os.geteuid() != 0:
        sys.exit('run as root: network namespaces and interfaces are made')
    with tempfile.TemporaryDirectory(prefix='whole-networks-') as folder:
        lab = Lab(options, Path(folder))
        try:
            main(lab)
        except Exception as error:  # noqa: BLE001 - whatever stopped the run is a failure of it
            check('the run came to its end', False, f'{type(error).__name__}: {error}')
        finally:
            for name in list(lab.processes):
                lab.stop(name)
            if joint.failures:
                for log in sorted(lab.work.glob('*.log')):
                    print(f'--- {log.name}\n' + '\n'.join(log.read_text(errors='replace').splitlines()[-25:]))
            lab.network_down()
    if joint.failures:
        sys.exit(f"{len(joint.failures)} failed: {'; '.join(joint.failures)}")
    print('all passed')

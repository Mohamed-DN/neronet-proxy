#!/usr/bin/env python3
"""Use the SMB bridge of NeroFS, which phones open in their file app, through a real NeroNet mesh.

This machine is the file server: NeroFS and its bridge are installed on it as their documentation says, and
`sovereign-node -dataplane tun` runs beside them. Two more hosts live in network namespaces, each with a node.

  behaviour  the bridge's own tests, from another host and through the mesh
  rules      only the allowed device reaches the bridge, and only its port
  breaks     a copy goes on when the server's node restarts
  cut-off    a quarantine stops a copy within CUT_LIMIT seconds, and access returns afterwards
  files      every file the bridge acknowledged is whole after both
  home       the same bridge as a service of the home network: through the node of another computer, for a phone
             that must not need NeroNet on the file server itself (ADR 0058)

Run as root on a disposable machine with systemd, with an empty database. It installs services and users:

  DATABASE_URL=postgresql://... VALKEY_URL=redis://... scripts/dev/test-nerofs-bridge.py \\
    --node ./sovereign-node --nerofs ./nerofs-server --source ./nerofs --python ./venv/bin/python

Needs what test-nerofs-joint.py needs, Samba with its modules, nftables, and smbprotocol in the given Python.
"""
import argparse
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

spec = importlib.util.spec_from_file_location('joint', Path(__file__).with_name('test-nerofs-joint.py'))
joint = importlib.util.module_from_spec(spec)
spec.loader.exec_module(joint)
check, until, sh, CUT_LIMIT = joint.check, joint.until, joint.sh, joint.CUT_LIMIT

SMB_PORT, OTHER_PORT = 445, 9090
RESTARTS = 5
HOME_NODE = '10.77.0.13'


def inside(host, *args):
    # The bridge's services belong to the machine and not to a namespace, so the server's node runs there too. The others
    # need their own /sys, which `ip netns exec` gives them: a node looks there for an interface left over from before.
    return [*([] if host == 'server' else ['ip', 'netns', 'exec', joint.netns(host)]), *map(str, args)]


joint.inside = inside


class Lab(joint.Lab):
    def network_up(self):
        self.server = joint.HOSTS.pop('server')
        joint.HOSTS['home'] = HOME_NODE
        super().network_up()

    def overlay(self, host):
        if host != 'server':
            return super().overlay(host)
        out = subprocess.run(['ip', '-4', '-j', 'addr', 'show', 'dev', 'nero0'], capture_output=True, text=True).stdout
        links = joint.json.loads(out or '[]')
        return next((a['local'] for link in links for a in link.get('addr_info', [])), None)

    def nodes_up(self):
        # The node at home starts later, in its own test.
        namespaces = dict(joint.HOSTS)
        del joint.HOSTS['home']
        joint.HOSTS['server'] = self.server
        try:
            super().nodes_up()
        finally:
            joint.HOSTS.clear()
            joint.HOSTS.update(namespaces)

    def bridge_up(self):
        users = self.work / 'users'
        packaging = self.options.source / 'packaging'
        sh(packaging / 'smb-bridge/test/server.sh', self.options.nerofs, packaging / 'systemd/nerofs.service',
           users, '100.64.0.0/10', f'{HOME_NODE}/32')
        self.users = users.read_text().split()
        empty = self.work / 'empty'
        empty.mkdir()
        self.start('other-service', [sys.executable, '-m', 'http.server', OTHER_PORT, '--directory', empty])

    def client(self, *args):
        return joint.inside('allowed', self.options.python, self.options.source / 'packaging/smb-bridge/test/bridge_test.py',
                            '--server', self.address['server'], *(f'--user={u}' for u in self.users), *args)


def test_rules(lab):
    everything = until(lambda: all(
        lab.opens(h, p) for h in ('allowed', 'other') for p in (SMB_PORT, OTHER_PORT)), 60)
    check('with no rule, both devices reach both ports', everything is not None)
    if everything is None:
        raise RuntimeError('the bridge cannot be reached through the mesh')
    lab.api('POST', '/acl/rules', {
        'source_cidr': f"{lab.address['allowed']}/32", 'destination_cidr': f"{lab.address['server']}/32",
        'protocol': 'TCP', 'port_start': SMB_PORT, 'port_end': SMB_PORT, 'action': 'ACCEPT', 'priority': 10,
        'description': 'files on the phone'})
    waited = until(lambda: not lab.opens('other', SMB_PORT), CUT_LIMIT)
    check('a device with no rule cannot open the bridge', waited is not None)
    check('the allowed device reaches the bridge', until(lambda: lab.opens('allowed', SMB_PORT), CUT_LIMIT) is not None)
    check('the allowed device reaches no other port', not lab.opens('allowed', OTHER_PORT))


def test_behaviour(lab):
    result = subprocess.run(lab.client('--large-mib', 256, 'suite'), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, timeout=600)
    print(result.stdout, flush=True)
    check("the bridge's own tests pass through the mesh", result.returncode == 0)


def test_copy(lab):
    ledger = lab.work / 'ledger'
    ledger.touch()

    def files():
        return len(ledger.read_text().splitlines())

    lab.start('copy', lab.client('load', 'joint-copy', ledger))
    if until(lambda: files() >= 10, 30) is None:
        raise RuntimeError('the copy did not get going')
    peers = sh('ss', '-Htn', 'state', 'established', f'( sport = :{SMB_PORT} )', capture_output=True, text=True).stdout
    check("the bridge sees the device's own address", lab.address['allowed'] in peers)

    # More than once: which end has to speak next when the node goes away is a matter of chance.
    slowest = 0
    for _ in range(RESTARTS):
        lab.stop('node-server')
        time.sleep(3)
        before = files()
        lab.node_up('server')
        back = until(lambda: files() >= before + 5, 60)
        if back is None or lab.processes['copy'].poll() is not None:
            slowest = None
            break
        slowest = max(slowest, back)
    check(f"the same copy goes on after each of {RESTARTS} restarts of the server's node", slowest is not None,
          f'at most {slowest and round(slowest, 1)} s')

    start = time.time()
    lab.api('POST', f"/nodes/{lab.node_id['allowed']}/quarantine", {'reason': 'test'})
    closed = until(lambda: not lab.opens('allowed', SMB_PORT), CUT_LIMIT)
    check('a quarantine closes the bridge to the device', closed is not None, f'{closed and round(closed, 1)} s')
    time.sleep(2 * CUT_LIMIT)
    last = ledger.stat().st_mtime - start
    check('and stops the copy under way', last <= CUT_LIMIT, f'{last:.1f} s')
    lab.kill('copy')

    lab.api('POST', f"/nodes/{lab.node_id['allowed']}/unquarantine", {})
    back = until(lambda: lab.opens('allowed', SMB_PORT), 60)
    check('access returns after the quarantine', back is not None, f'{back and round(back, 1)} s')
    result = subprocess.run(lab.client('verify', 'joint-copy', ledger), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, timeout=300)
    print(result.stdout, flush=True)
    check('every acknowledged file is whole', result.returncode == 0, f'{files()} files')


def test_home(lab):
    def nodes():
        found = lab.api('GET', '/nodes')
        return {n['id']: n for n in (found['nodes'] if isinstance(found, dict) else found)}

    known = set(nodes())
    # In a container a node has no network interface of its own, as the one of the home server.
    lab.node_up('home', dataplane='netstack', SOVEREIGN_LAN_NETWORKS=f'{joint.CONTROL}/32')
    if until(lambda: any(n.get('overlay_ipv4') for i, n in nodes().items() if i not in known), 60) is None:
        raise RuntimeError('the node at home did not join within 60 s')
    home = next(n for i, n in nodes().items() if i not in known)

    service = lab.api('POST', '/services', {
        'node_id': home['id'], 'name': 'Files', 'port': SMB_PORT, 'lan_host': joint.CONTROL, 'lan_port': SMB_PORT,
        'access': [{'subject': 'device', 'id': lab.node_id['allowed'], 'minutes': None}]})['service']
    lab.address['server'] = home['overlay_ipv4']  # the probes and the bridge's tests ask there from here on
    opened = until(lambda: lab.opens('allowed', SMB_PORT), 30)
    check('the allowed device reaches the bridge through the node at home', opened is not None, f'{opened and round(opened, 1)} s')
    check('a device that is not on its list does not', not lab.opens('other', SMB_PORT))
    check('nothing else of the file server is reached there', not lab.opens('allowed', OTHER_PORT))
    result = subprocess.run(lab.client('--large-mib', 64, 'suite'), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, timeout=600)
    print(result.stdout, flush=True)
    check("the bridge's own tests pass through the node at home", result.returncode == 0)

    ledger = lab.work / 'home-ledger'
    ledger.touch()
    lab.start('home-copy', lab.client('load', 'home-copy', ledger))
    if until(lambda: len(ledger.read_text().splitlines()) >= 10, 30) is None:
        raise RuntimeError('the copy through the node at home did not get going')
    start = time.time()
    lab.api('DELETE', f"/services/{service['id']}")
    closed = until(lambda: not lab.opens('allowed', SMB_PORT), CUT_LIMIT)
    check('taking the service away closes it', closed is not None, f'{closed and round(closed, 1)} s')
    time.sleep(2 * CUT_LIMIT)
    last = ledger.stat().st_mtime - start
    check('and stops the copy through it', last <= CUT_LIMIT, f'{last:.1f} s')
    lab.kill('home-copy')


def main():
    parser = argparse.ArgumentParser(description='The SMB bridge of NeroFS through NeroNet')
    parser.add_argument('--node', type=Path, required=True, help='sovereign-node binary')
    parser.add_argument('--nerofs', type=Path, required=True, help='nerofs-server binary')
    parser.add_argument('--source', type=Path, required=True, help='checkout of NeroFS, for the bridge and its tests')
    parser.add_argument('--python', type=Path, required=True, help='a Python with smbprotocol')
    options = parser.parse_args()
    for name in ('node', 'nerofs', 'source'):
        setattr(options, name, getattr(options, name).resolve())
    options.python = options.python.absolute()  # not resolved: a virtual environment is known by its link
    if os.geteuid() != 0:
        sys.exit('run as root on a disposable machine: it installs services and creates interfaces and namespaces')
    for variable in ('DATABASE_URL', 'VALKEY_URL'):
        if variable not in os.environ:
            sys.exit(f'{variable} is not set')
    if Path('/etc/nerofs').exists() or Path('/sys/class/net/nero0').exists():
        sys.exit('NeroFS or a node is already installed here; this test is for a disposable machine')

    with tempfile.TemporaryDirectory(prefix='nerofs-bridge-') as directory:
        lab = Lab(options, Path(directory))
        done = False
        try:
            lab.network_up()
            lab.control_plane_up()
            lab.nodes_up()
            lab.bridge_up()
            test_rules(lab)
            test_behaviour(lab)
            test_copy(lab)
            test_home(lab)
            done = True
        finally:
            if not done or joint.failures:
                for log in sorted(lab.work.glob('*.log')):
                    print(f'--- {log.name}\n' + '\n'.join(log.read_text(errors='replace').splitlines()[-40:]))
                subprocess.run(['journalctl', '--no-pager', '-n', '80', '-u', 'nerofs', '-u', 'nerosmb*'], check=False)
            for name in reversed(list(lab.processes)):
                lab.stop(name)
            lab.network_down()
    if joint.failures:
        sys.exit(f'{len(joint.failures)} failed: ' + '; '.join(joint.failures))


if __name__ == '__main__':
    main()

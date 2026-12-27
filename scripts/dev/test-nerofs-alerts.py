#!/usr/bin/env python3
"""A real NeroFS tells a real NeroNet node what is wrong with the storage (ADR 0059, docs/STORAGE_ALERTS.md).

On this machine, over loopback: the control plane, `sovereign-node -storage-socket`, and `nerofs-server` with two
datasets, linked to the node with its own command, `nerofs alerts neronet on`.

  linked     after the command the console knows the storage server and that all is well
  stopped    an orderly stop is told as one, not as a silence
  broken     a dataset that does not open arrives as a problem, without the name of the dataset
  off        `nerofs alerts neronet off` takes the server out of the console

Run it with an empty database:

  DATABASE_URL=postgresql://... VALKEY_URL=redis://... \\
    scripts/dev/test-nerofs-alerts.py --node ./sovereign-node --nerofs-bin ./nerofs-bin

`--nerofs-bin` holds nerofs-server and nerofs. Needs node, and console/backend with its dependencies installed.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile

spec = importlib.util.spec_from_file_location('joint', Path(__file__).with_name('test-nerofs-joint.py'))
joint = importlib.util.module_from_spec(spec)
spec.loader.exec_module(joint)
check, until = joint.check, joint.until

joint.CONTROL = '127.0.0.1'
joint.API = 'http://127.0.0.1:8081/api'
# The name must reach nobody: the alert goes through NeroNet and perhaps through a push service.
PRIVATE = 'diary-of-anna'
PATIENCE = 90


class Lab(joint.Lab):
    def node_up(self):
        clean = {k: v for k, v in os.environ.items() if not k.lower().endswith('_proxy')}
        self.link = self.work / 'storage.sock'
        self.start('node', [
            self.options.node, '-control-url', 'http://127.0.0.1:8081', '-dataplane', 'netstack',
            '-identity', self.work / 'node.key', '-storage-socket', self.link,
            '-socks-addr', '127.0.0.1:0', '-http-addr', '127.0.0.1:0'],
            env={**clean, 'SOVEREIGN_REGISTRATION_TOKEN': self.secrets['SOVEREIGN_REGISTRATION_TOKEN']})

    def nerofs_config(self):
        self.admin = self.work / 'admin.sock'
        text = f'''config_version = 2
[admin]
socket = "{self.admin}"
[[zone]]
name = "here"
trusted = true
cidrs = ["127.0.0.0/8"]
[[listener]]
name = "here"
protocol = "nfs"
address = "127.0.0.1"
port = 20490
zones = ["here"]
'''
        for name in ('family', PRIVATE):
            for part in ('journal', 'metadata', 'data'):
                (self.work / name / part).mkdir(parents=True, mode=0o700)
            home = self.work / name
            text += f'''[[dataset]]
name = "{name}"
journal_dir = "{home}/journal"
metadata_dir = "{home}/metadata"
data_dir = "{home}/data"
[[export]]
name = "{name}"
dataset = "{name}"
zones = ["here"]
'''
        (self.work / 'state').mkdir()
        (self.work / 'nerofs.toml').write_text(text)

    def nerofs_up(self):
        self.start('nerofs', [self.options.nerofs_bin / 'nerofs-server', 'serve', '--config', self.work / 'nerofs.toml'],
                   env={**os.environ, 'STATE_DIRECTORY': str(self.work / 'state')})
        if until(lambda: self.nerofs('status').stdout.strip(), 30) is None:
            raise RuntimeError('nerofs-server did not answer within 30 s')

    def nerofs(self, *args):
        return subprocess.run([self.options.nerofs_bin / 'nerofs', '--socket', self.admin, *args],
                              capture_output=True, text=True)

    def servers(self):
        return self.api('GET', '/storage')['servers']

    def known(self, state, broken=False):
        servers = self.servers()
        return len(servers) == 1 and servers[0]['state'] == state and bool(servers[0]['open']) == broken


def main(lab):
    lab.control_plane_up()
    lab.node_up()
    if until(lab.link.exists, 60) is None:
        raise RuntimeError('the node made no socket for the storage server')
    lab.nerofs_config()
    lab.nerofs_up()
    check('nothing is told before somebody turns it on', lab.servers() == [])

    turned = lab.nerofs('alerts', 'neronet', 'on', '--node-socket', lab.link)
    check('nerofs turns the link on', turned.returncode == 0, turned.stderr.strip())
    waited = until(lambda: lab.known('heard'), PATIENCE)
    check('the console knows the storage server, and that all is well', waited is not None, lab.servers())

    server = lab.processes['nerofs']
    server.send_signal(signal.SIGTERM)
    server.wait(30)
    check('an orderly stop is told as one', until(lambda: lab.known('stopped'), PATIENCE) is not None, lab.servers())

    for file in (lab.work / PRIVATE / 'metadata').rglob('*'):
        if file.is_file():
            file.write_bytes(b'x' * 99)
    lab.nerofs_up()
    waited = until(lambda: lab.known('heard', broken=True), PATIENCE)
    told = json.dumps(lab.servers())
    check('a dataset that does not open is told', waited is not None, told)
    check('and its name is not', PRIVATE not in told)

    turned = lab.nerofs('alerts', 'neronet', 'off')
    check('nerofs turns the link off', turned.returncode == 0, turned.stderr.strip())
    check('and the console forgets the server', until(lambda: lab.servers() == [], PATIENCE) is not None, lab.servers())


def run(lab, test):
    """Runs `test`, stops what it started, and ends with a failure if there was one."""
    try:
        test(lab)
    except Exception as error:  # noqa: BLE001 - whatever stopped the run is a failure of it
        check('the run came to its end', False, f'{type(error).__name__}: {error}')
    finally:
        for name in list(lab.processes):
            lab.stop(name)
        if joint.failures:
            for log in sorted(lab.work.glob('*.log')):
                print(f'--- {log.name}\n' + '\n'.join(log.read_text(errors='replace').splitlines()[-25:]))
    if joint.failures:
        sys.exit(f"{len(joint.failures)} failed: {'; '.join(joint.failures)}")
    print('all passed')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--node', type=Path, required=True)
    parser.add_argument('--nerofs-bin', type=Path, required=True)
    options = parser.parse_args()
    options.node, options.nerofs_bin = options.node.resolve(), options.nerofs_bin.resolve()
    with tempfile.TemporaryDirectory(prefix='nerofs-alerts-') as folder:
        run(Lab(options, Path(folder)), main)

#!/usr/bin/env python3
"""A space from the first request to its end, with a real NeroNet and a real NeroFS (ADR 0071).

On this machine, over loopback: the control plane, `nerofs-server` with a dataset for spaces, and between them the
program of NeroFS that fetches the orders, `nerofs-spaces run`. No node and no root.

  made       somebody asks, and NeroFS has an open space of that size
  password   its person sees the first password once
  size       another size reaches NeroFS
  closed     a closed space is closed in NeroFS, and still there
  stuck      a program that lost its record closes nothing: NeroNet says so, orders it no more, and lets it be put away
  token      a token that was replaced fetches nothing more

What makes accounts for phones, the SMB bridge, needs root and a machine of its own. A few lines here answer in its place,
with the words of NeroFS's docs/SMB_BRIDGE.md; NeroFS tests the real one, and test-nerofs-bridge.py uses it.

Run it with an empty database:

  DATABASE_URL=postgresql://... VALKEY_URL=redis://... \\
    scripts/dev/test-nerofs-spaces.py --nerofs-bin ./nerofs-bin --source ./nerofs

`--nerofs-bin` holds nerofs-server and nerofs, `--source` is NeroFS's repository at the same commit. Needs node, and
console/backend with its dependencies installed.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import socket
import sys
import tempfile
import threading

spec = importlib.util.spec_from_file_location('alerts', Path(__file__).with_name('test-nerofs-alerts.py'))
alerts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(alerts)
joint, check, until = alerts.joint, alerts.check, alerts.until

ADDRESS = 'http://127.0.0.1:8081'
PATIENCE = 30
LETTERS = 'abcdefghjkmnpqrstuvwxyz23456789'


class Bridge(threading.Thread):
    """Answers in place of nerosmb-spaces."""

    def __init__(self, path):
        super().__init__(daemon=True)
        self.given, self.asked = {}, []
        self.listener = socket.socket(socket.AF_UNIX)
        self.listener.bind(str(path))
        self.listener.listen()

    def run(self):
        while True:
            connection, _ = self.listener.accept()
            with connection, connection.makefile('rw') as stream:
                stream.write(json.dumps(self.answer(json.loads(stream.readline()))) + '\n')

    def answer(self, request):
        self.asked.append(request['word'])
        if request['word'] == 'sync':
            return {'ok': True, 'spaces': []}
        if request['id'] in self.given:
            return {'ok': False, 'reason': 'has_password'}
        password = '-'.join(''.join(secrets.choice(LETTERS) for _ in range(4)) for _ in range(5))
        self.given[request['id']] = password
        return {'ok': True, 'password': password}


class Lab(alerts.Lab):
    def nerofs_config(self):
        super().nerofs_config()
        home = self.work / 'spaces'
        for part in ('journal', 'metadata', 'data', 'socket'):
            (home / part).mkdir(parents=True, mode=0o700)
        with open(self.work / 'nerofs.toml', 'a') as config:
            config.write(f'''[[dataset]]
name = "spaces"
journal_dir = "{home}/journal"
metadata_dir = "{home}/metadata"
data_dir = "{home}/data"
[spaces]
dataset = "spaces"
zones = ["here"]
max_spaces = 5
max_space_gib = 4
max_total_gib = 8
socket = "{home}/socket/spaces.sock"
''')

    def program_up(self, token):
        """As its unit starts it; `nerofs-spaces connect`, which needs root, writes the same two files."""
        settings = self.work / 'credentials'
        settings.mkdir(mode=0o700, exist_ok=True)
        (settings / 'address').write_text(ADDRESS + '\n')
        (settings / 'token').write_text(token + '\n')
        (self.work / 'orders').mkdir(exist_ok=True)
        self.start('nerofs-spaces', [sys.executable, self.options.source / 'packaging/spaces/nerofs-spaces', 'run'], env={
            **os.environ, 'CREDENTIALS_DIRECTORY': str(settings), 'STATE_DIRECTORY': str(self.work / 'orders'),
            'NEROFS_SPACES_SOCKET': str(self.work / 'spaces/socket/spaces.sock'),
            'NEROFS_BRIDGE_SOCKET': str(self.work / 'bridge.sock')})

    def mine(self, name='anna'):
        return next((s for s in self.api('GET', '/spaces/mine')['spaces'] if s['name'] == name), {})

    def in_nerofs(self, name='anna'):
        """The line of the space in `nerofs space list`: name, number, open or closed, used, limit."""
        return next((line for line in self.nerofs('space', 'list').stdout.splitlines() if line.startswith(name + ' ')), '')


def refused(lab, method, path, body):
    try:
        lab.api(method, path, body)
    except RuntimeError as error:
        return str(error)
    return None


def main(lab):
    own = {'current_password': lab.secrets['SOVEREIGN_ADMIN_PASS']}
    lab.control_plane_up()
    lab.nerofs_config()
    lab.nerofs_up()
    bridge = Bridge(lab.work / 'bridge.sock')
    bridge.start()

    server = lab.api('POST', '/spaces/providers', {'name': 'home', 'host': 'files.example', 'max_gib': 4, **own})
    lab.program_up(server['token'])
    space = lab.api('POST', '/spaces', {'provider_id': server['id'], 'name': 'anna', 'size_gib': 1})['id']
    waited = until(lambda: lab.mine()['status'] == 'open', PATIENCE)
    check('a space that is asked for is made', waited is not None, lab.mine())
    # 1 GB is 1000 ** 3 bytes. A NeroFS from before 27 December 2026 makes 1 GiB of it.
    check('NeroFS has it open, with its size', re.search(r'\bopen\b.*\b(953\.6 MiB|1\.0 GiB)', lab.in_nerofs()), lab.in_nerofs())

    shown = lab.api('POST', f'/spaces/{space}/password', own)
    check('its person sees the first password', shown['password'] in bridge.given.values())
    again = refused(lab, 'POST', f'/spaces/{space}/password', own)
    check('once', again is not None and shown['password'] not in again, again)

    lab.api('PUT', f'/spaces/{space}/size', {'size_gib': 2})
    waited = until(lambda: re.search(r'\bopen\b.*\b(1\.8 GiB|2\.0 GiB)', lab.in_nerofs()), PATIENCE)
    check('another size reaches NeroFS', waited is not None, lab.in_nerofs())

    lab.api('POST', f'/spaces/{space}/close')
    waited = until(lambda: lab.mine()['status'] == 'closed', PATIENCE)
    check('it is closed', waited is not None, lab.mine())
    check('in NeroFS too, and not gone', re.search(r'\bclosed\b', lab.in_nerofs()), lab.in_nerofs())

    left = lab.api('POST', '/spaces', {'provider_id': server['id'], 'name': 'carla', 'size_gib': 1})['id']
    check('a second one is made', until(lambda: lab.mine('carla')['status'] == 'open', PATIENCE) is not None)
    lab.stop('nerofs-spaces')
    (lab.work / 'orders/orders.json').unlink()
    lab.program_up(server['token'])
    waited = until(lambda: lab.mine('carla').get('missing') and lab.mine().get('missing'), PATIENCE)
    check('without its record the program tells of no space, and NeroNet says that they are missing', waited is not None)
    check('and concludes nothing from it', (lab.mine('carla')['status'], lab.mine()['status']) == ('open', 'closed'))
    lab.api('POST', f'/spaces/{left}/close')
    waited = until(lambda: lab.mine('carla').get('stuck'), PATIENCE)
    check('a closing that is refused for good is told', waited is not None, lab.mine('carla'))
    check('it is still open in NeroFS', re.search(r'\bopen\b', lab.in_nerofs('carla')), lab.in_nerofs('carla'))
    # The command that the console shows for it, with the number: one of that name may be another space.
    listed = [s for p in lab.api('GET', '/spaces')['providers'] for s in p['spaces'] if s['id'] == left]
    lab.nerofs('space', 'close', 'carla', '--id', str(listed[0]['number']))
    check('its owner closes it there', re.search(r'\bclosed\b', lab.in_nerofs('carla')), lab.in_nerofs('carla'))
    lab.api('DELETE', f'/spaces/{left}/request')
    lab.api('DELETE', f'/spaces/{space}/request')
    check('an administrator puts both away', not lab.mine('carla') and not lab.mine())

    lab.api('POST', f'/spaces/providers/{server["id"]}/token', own)
    second = lab.api('POST', '/spaces', {'provider_id': server['id'], 'name': 'bruno', 'size_gib': 1})['id']
    log = lab.work / 'nerofs-spaces.log'
    check('the program is told that its token is over', until(lambda: 'no orders' in log.read_text(), PATIENCE) is not None)
    check('and makes nothing more', 'bruno' not in lab.nerofs('space', 'list').stdout, second)
    check('no password is in a log', not any(
        password in file.read_text(errors='replace') for file in lab.work.glob('*.log') for password in bridge.given.values()))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--nerofs-bin', type=Path, required=True)
    parser.add_argument('--source', type=Path, required=True)
    options = parser.parse_args()
    options.nerofs_bin, options.source = options.nerofs_bin.resolve(), options.source.resolve()
    with tempfile.TemporaryDirectory(prefix='nerofs-spaces-') as folder:
        alerts.run(Lab(options, Path(folder)), main)

#!/usr/bin/env python3
"""The https door as a container (ADR 0064, docker-compose.gateway-door.yml), beside a real gateway and console.

    scripts/dev/scenarios/door.py

The stack is up, started with docker-compose.gateway.yml, docker-compose.gateway-door.yml and docker-compose.gateway-wake.yml among
NERONET_EXTRA_COMPOSE_FILE, NERONET_LAN_NETWORKS=172.16.0.0/12 and NERONET_LAN_OWN set, and has a gateway, a door and a waker.
A container stands in for a thing at home. The door says of its page that a certificate is missing, makes a key to ask
with, gets a certificate made here into its volume, and then says that the program answers. The browser's side is scripts/dev/test-door.py.
"""
import contextlib
import json
import os
import pathlib
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[3]
API = os.environ.get('NERONET_API_URL') or f"http://127.0.0.1:{8081 + int(os.environ.get('NERONET_PORT_OFFSET', '0'))}"
ENGINE = os.environ.get('NERONET_ENGINE', 'docker')
FILES = ['docker-compose.yml', *os.environ['NERONET_EXTRA_COMPOSE_FILE'].split()]
PROGRAM = f"{os.environ.get('COMPOSE_PROJECT_NAME', 'neronet')}-door-program"
ENDING = 'casa.example.com'
SECRETS = dict(line.split('=', 1) for line in (ROOT / '.env').read_text().splitlines() if '=' in line and line[0] != '#')


def run(*args, **options):
    return subprocess.run([str(a) for a in args], cwd=ROOT, check=True, text=True, capture_output=True, **options).stdout.strip()


def compose(*args, **options):
    return run(ENGINE, 'compose', *(part for f in FILES for part in ('-f', f)), *args, **options)


token = None


def api(method, path, body=None):
    request = urllib.request.Request(f'{API}/api{path}', method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={'Content-Type': 'application/json', **({'Authorization': f'Bearer {token}'} if token else {})})
    try:
        with urllib.request.urlopen(request, timeout=20) as answer:
            return json.load(answer)
    except urllib.error.HTTPError as refused:
        raise RuntimeError(f'{method} {path}: {refused.code} {refused.read()[:300]}') from None


def until(what, seconds):
    end = time.time() + seconds
    while not (found := what()) and time.time() < end:
        time.sleep(2)
    return found


def check(what, good, seen=''):
    print(('ok    ' if good else 'FAIL  ') + what + ('' if good else f' ({seen})'), flush=True)
    if not good:
        print(compose('logs', '--tail', '40', 'door', 'gateway', 'waker'))
        sys.exit(1)


password = {'current_password': SECRETS['SOVEREIGN_ADMIN_PASS']}
token = api('POST', '/auth/login', {'username': 'admin', 'password': SECRETS['SOVEREIGN_ADMIN_PASS']})['token']
api('PUT', '/organizations/org-default', {'search_domain': ENDING})
node = until(lambda: next(iter(api('GET', '/services/door')['devices']), None), 120)
check('the gateway offers the door of its neighbour', node, api('GET', '/services/door'))
check('and gets it', api('PUT', '/services/door', {'node_id': node['id'], **password})['ready'])

door = compose('ps', '-q', 'door')
network = next(iter(json.loads(run(ENGINE, 'inspect', door))[0]['NetworkSettings']['Networks']))
image = run(ENGINE, 'inspect', '-f', '{{.Config.Image}}', door)
answer = r"while true; do printf 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok' | nc -l -p 8000; done"
run(ENGINE, 'run', '-d', '--name', PROGRAM, '--network', network, '--entrypoint', 'sh', image, '-c', answer)
try:
    at = json.loads(run(ENGINE, 'inspect', PROGRAM))[0]['NetworkSettings']['Networks'][network]['IPAddress']
    page = api('POST', '/services', {'node_id': node['id'], 'name': 'Photos', 'kind': 'web', 'lan_host': at, 'lan_port': 8000, 'page': True,
                                     'access': []})['service']['id']

    def state():
        return next(s for s in api('GET', '/services')['services'] if s['id'] == page)['page']['state']

    # What wakes computers sees the network of this machine for the gateway, which sees none (ADR 0073). At home what the
    # gateway sends goes through this machine, which so learns the card. Here the engine keeps its networks apart, so the
    # thing joins the gateway's, and this machine talks to it itself, before the gateway looks: it looks when it hears of a
    # service, then every five minutes.
    near = next(iter(json.loads(run(ENGINE, 'inspect', compose('ps', '-q', 'gateway')))[0]['NetworkSettings']['Networks']))
    run(ENGINE, 'network', 'connect', near, PROGRAM)
    beside = json.loads(run(ENGINE, 'inspect', PROGRAM))[0]['NetworkSettings']['Networks'][near]['IPAddress']
    with contextlib.suppress(OSError):
        socket.create_connection((beside, 8000), 5).close()
    sleeper = api('POST', '/services', {'node_id': node['id'], 'name': 'Sleeper', 'kind': 'web', 'lan_host': beside, 'lan_port': 8000,
                                        'wake': True, 'access': []})['service']['id']
    wake = lambda: next(s for s in api('GET', '/services')['services'] if s['id'] == sleeper)['wake']
    check('the gateway learns from its helper how to wake a computer', until(lambda: wake() == 'ready', 120), wake())
    api('DELETE', f'/services/{sleeper}')
    check('without a certificate the door says so', until(lambda: state() == 'no_certificate', 120), state())
    # With a row as the console makes it, but no account anywhere: the door makes a key and asks with it, and nothing is
    # ordered, because the records of the domain are not there.
    compose('exec', '-T', 'postgres', 'sh', '-c', 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"', input='''
        INSERT INTO door_certificates (organization_id, directory, account_url, account_key, authority, proof_domain, proof_token)
        VALUES ('org-default', 'https://authority.invalid/', 'https://authority.invalid/1', 'none', 'authority.invalid', 'proof.invalid', 'none')''')
    api('PUT', '/services/door', {'node_id': node['id'], **password})  # the devices hear of it
    check('the door asks for a certificate with a key of its own', until(lambda: api('GET', '/services/door/certificate')['door_asked'], 180))
    kept = compose('exec', '-T', 'door', 'stat', '-c', '%a %u', '/certificates/next.pem')
    check('which only its user can read', kept == '600 10002', kept)
    look = ('exec', '-T', 'door', 'sha256sum', '/certificates/next.pem')
    before = compose(*look)
    compose('restart', 'door')
    time.sleep(10)  # it has read its files by then, and would have made another key
    check('and which it still has after a restart', compose(*look) == before)
    # In the door's volume, as its user, which nobody else may enter.
    made = run('openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '30', '-subj', '/CN=door',
               '-addext', f'subjectAltName=DNS:*.{ENDING}', '-keyout', '-')
    key, _, chain = made.partition('-----BEGIN CERTIFICATE-----')
    for name, text in (('privkey.pem', key), ('fullchain.pem', f'-----BEGIN CERTIFICATE-----{chain}')):
        compose('exec', '-T', 'door', 'sh', '-c', f'umask 077; cat > /certificates/{name}', input=text + '\n')
    compose('restart', 'door')
    check('with one it brings visitors to the program', until(lambda: state() == 'answers', 150), state())
    mounts = json.loads(run(ENGINE, 'inspect', compose('ps', '-q', 'gateway')))[0]['Mounts']
    check('and the gateway has no way to the key', mounts and not any('certificates' in str(m) for m in mounts), mounts)
finally:
    try:
        run(ENGINE, 'rm', '-f', PROGRAM)
    finally:
        compose('exec', '-T', 'postgres', 'sh', '-c', 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
                input="DELETE FROM door_certificates WHERE authority = 'authority.invalid'")
print('all passed')

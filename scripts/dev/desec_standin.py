"""What scripts/dev/test-door.py asks in place of deSEC: domains, tokens and their rules, and one kind of record.

It follows desec.readthedocs.io as read on 24 December 2026: a new token may write everything until it has rules, the most
exact rule decides, and only a token with perm_manage_tokens sees tokens. The records go to pebble-challtestsrv, which the
test authority asks.
"""
import json
import secrets
import threading
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

STRONG = 'a-token-for-the-whole-account'


class Desec:
    def __init__(self, port, dns):
        self.dns, self.domains, self.log = dns, [], []
        self.tokens = {STRONG: {'id': str(uuid.uuid4()), 'perm_manage_tokens': True, 'perm_create_domain': True, 'rules': []}}
        desec = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def answer(self):
                size = int(self.headers.get('Content-Length') or 0)
                body = json.loads(self.rfile.read(size)) if size else None
                secret = self.headers.get('Authorization', '').removeprefix('Token ')
                status, said = desec.serve(secret, self.command, self.path.removeprefix('/api/v1'), body)
                desec.log.append((self.command, self.path, status))
                raw = b'' if said is None else json.dumps(said).encode()
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            do_GET = do_POST = do_PUT = do_DELETE = answer

        self.server = ThreadingHTTPServer(('127.0.0.1', port), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def may_write(self, token, domain, record):
        """No rule at all is a yes. Otherwise the rule that names most says it, the domain before the name before the type."""
        if not token['rules']:
            return True
        asked = (domain, record['subname'], record['type'])
        fits = [r for r in token['rules'] if all(want in (None, have) for want, have in zip(r['what'], asked))]
        return max(fits, key=lambda r: [part is not None for part in r['what']])['perm_write']

    def serve(self, secret, method, path, body):
        token = self.tokens.get(secret)
        if token is None:
            return 401, {'detail': 'Invalid token.'}
        no = (403, {'detail': 'Insufficient token permissions.'})
        match [method, *path.strip('/').split('/')]:
            case ['GET', 'domains']:
                return 200, [{'name': d} for d in self.domains]
            case ['POST', 'domains']:
                if not token.get('perm_create_domain'):
                    return no
                self.domains.append(body['name'])
                return 201, body
            case ['PUT', 'domains', domain, 'rrsets']:
                if domain not in self.domains:
                    return 404, None
                if not all(self.may_write(token, domain, r) for r in body):
                    return no
                for r in body:
                    self.publish(f"{r['subname']}.{domain}.", [t.strip('"') for t in r['records']])
                return 200, body
            case ['POST', 'auth', 'logout']:
                del self.tokens[secret]
                return 204, None
        if path.startswith('/auth/tokens/') and not token.get('perm_manage_tokens'):
            return no
        match [method, *path.strip('/').split('/')]:
            case ['GET', 'auth', 'tokens']:
                return 200, [{'id': t['id']} for t in self.tokens.values()]
            case ['POST', 'auth', 'tokens']:
                made = secrets.token_urlsafe(21)
                self.tokens[made] = {'id': str(uuid.uuid4()), 'rules': []}
                return 201, {'id': self.tokens[made]['id'], 'token': made}
            case ['POST', 'auth', 'tokens', which, 'policies', 'rrsets']:
                rules = next(t for t in self.tokens.values() if t['id'] == which)['rules']
                what = (body['domain'], body['subname'], body['type'])
                if not rules and what != (None, None, None):
                    return 400, {'detail': 'the default rule comes first'}
                rules.append({'what': what, 'perm_write': body['perm_write']})
                return 201, body
            case ['DELETE', 'auth', 'tokens', which]:
                self.tokens = {k: t for k, t in self.tokens.items() if t['id'] != which}
                return 204, None
        return 404, None

    def publish(self, host, texts):
        self.tell('clear-txt', host=host)
        for text in texts:
            self.tell('set-txt', host=host, value=text)

    def tell(self, what, **values):
        """Changes what the name servers of the test say."""
        urllib.request.urlopen(urllib.request.Request(f'{self.dns}/{what}', json.dumps(values).encode()), timeout=5).close()

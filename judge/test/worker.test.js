import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify, createPublicKey } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare } from 'miniflare';

const PREFIX = 'nero-survival-v1\n';
const TOKEN = '1234:abcdefghijklmnopqrstuvwxyz';
const T0 = 1_800_000_000;

function identity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { public: raw.toString('hex'), privateKey };
}

function envelope(who, payload, type = 'judge-request') {
  const bytes = Buffer.from(JSON.stringify(payload));
  const signed = Buffer.concat([Buffer.from(`${PREFIX}${type}\n`), bytes]);
  return { payload: bytes.toString('base64'), signature: sign(null, signed, who.privateKey).toString('hex') };
}

/** The payload of a grant, once its signature has held as a device would check it. */
function openGrant(grant, key) {
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(key, 'hex')]);
  const bytes = Buffer.from(grant.payload, 'base64');
  const signed = Buffer.concat([Buffer.from(`${PREFIX}grant\n`), bytes]);
  const publicKey = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  assert.ok(verify(null, signed, publicKey, Buffer.from(grant.signature, 'hex')), 'the signature of the grant');
  return JSON.parse(bytes);
}

/** Telegram, as far as the judge uses it. */
async function makeTelegram() {
  const telegram = { calls: [], down: false, next: 1 };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const [, token, method] = request.url.split('/');
    if (telegram.down) {
      response.writeHead(502).end('no');
      return;
    }
    telegram.calls.push({ token, method, body: JSON.parse(Buffer.concat(chunks)) });
    const result = method === 'sendMessage' ? { message_id: telegram.next++ } : true;
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  telegram.base = `http://127.0.0.1:${server.address().port}`;
  telegram.close = () => new Promise((done) => server.close(done).closeAllConnections());
  telegram.of = (method) => telegram.calls.filter((call) => call.method === method).map((call) => call.body);
  return telegram;
}

async function sources() {
  const names = ['test/judge-under-test.js', 'src/worker.js', 'src/rules.js', 'src/texts.js'];
  const read = (name) => readFile(new URL(`../${name}`, import.meta.url), 'utf8');
  return Object.fromEntries(
    await Promise.all(names.map(async (name) => [name, { type: 'esm', contents: await read(name) }]))
  );
}

class Bench {
  static async open(t) {
    const bench = new Bench();
    bench.home = identity();
    bench.standin = identity();
    bench.telegram = await makeTelegram();
    bench.folder = await mkdtemp(join(tmpdir(), 'judge-'));
    bench.at = T0;
    bench.heard = T0;
    bench.counter = 0;
    await bench.start();
    t.after(async () => {
      await bench.worker.dispose();
      await bench.telegram.close();
      await rm(bench.folder, { recursive: true });
    });
    return bench;
  }

  async start(vars = {}) {
    const text = (value) => ({ type: 'text', value });
    this.worker = new Miniflare({
      telemetry: { enabled: false },
      resourcePersistencePath: this.folder,
      workers: [
        {
          config: {
            name: 'judge',
            compatibilityDate: '2026-12-01',
            manifest: { mainModule: 'test/judge-under-test.js', modulesRoot: this.folder, modules: await sources() },
            env: {
              JUDGE: { type: 'durable-object', worker: 'judge', exportName: 'Judge' },
              HOME_KEY: text(vars.HOME_KEY ?? this.home.public),
              TELEGRAM_BASE: text(this.telegram.base)
            },
            exports: { Judge: { type: 'durable-object', storage: 'sqlite' } }
          }
        }
      ]
    });
    await this.worker.ready;
    await this.go(0);
  }

  call(path, options) {
    return this.worker.dispatchFetch(`https://judge.example${path}`, options);
  }

  async go(seconds) {
    this.at += seconds;
    await (await this.call(`/test/clock?at=${this.at}`)).arrayBuffer();
  }

  async post(path, body, headers = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const response = await this.call(path, { method: 'POST', body: text, headers });
    const answer = await response.text();
    assert.ok(!answer.includes(TOKEN), 'no answer holds the token of the bot');
    return { status: response.status, body: JSON.parse(answer) };
  }

  send(who, payload) {
    this.counter = Math.max(this.counter + 1, this.at * 1000);
    return this.post('/v1/request', envelope(this[who], { from: who, counter: this.counter, ...payload }));
  }

  /** A judge that remembers nothing says so, with the challenge that its setup has to repeat. */
  async challenge() {
    return (await this.send('home', { event: 'hello', number: 0, read: null })).body.challenge;
  }

  async setup(more = {}, challenge = undefined) {
    const shares = { share_network: 'c'.repeat(64), share_people: 'd'.repeat(64) };
    const person = { chat: 42, person: 42, language: 'en' };
    const settings = {
      standin_key: this.standin.public,
      bot_token: TOKEN,
      ...person,
      ...shares,
      box_number: 1,
      ...more
    };
    return this.send('home', { event: 'setup', number: 0, challenge: challenge ?? (await this.challenge()), settings });
  }

  async hello(read = null) {
    this.heard = this.at;
    return (await this.send('home', { event: 'hello', number: 1, read })).body;
  }

  async watch(more = {}) {
    const seen = {
      heard_home_at: this.heard,
      box_number: 1,
      box_at: this.at - 180,
      ready: true,
      last: 0,
      stopped: null
    };
    return (await this.send('standin', { event: 'watch', ...seen, ...more })).body;
  }

  async minutes(count, { home, standin = {} } = {}) {
    for (let i = 0; i < count; i += 1) {
      await this.go(60);
      if (home !== undefined) await this.hello(home);
      if (standin) await this.watch(standin);
      await (await this.call('/test/ring')).arrayBuffer();
    }
  }

  get secret() {
    return this.telegram.of('setWebhook').at(-1).secret_token;
  }

  update(update, secret = this.secret) {
    return this.post('/v1/telegram', update, { 'X-Telegram-Bot-Api-Secret-Token': secret });
  }

  press(data, { from = 42, secret } = {}) {
    const message = { message_id: 1, chat: { id: 42, type: 'private' } };
    return this.update({ update_id: 1, callback_query: { id: 'q1', data, from: { id: from }, message } }, secret);
  }

  /** The id of a button of the newest message that has it. */
  button(text) {
    const all = this.telegram.calls.flatMap((call) => call.body.reply_markup?.inline_keyboard ?? []).flat();
    return all.findLast((button) => button.text === text)?.callback_data;
  }

  /** What is sent after an answer arrives a moment later. */
  async until(holds) {
    for (let i = 0; i < 200; i += 1) {
      const value = await holds();
      if (value) return value;
      await new Promise((done) => setTimeout(done, 10));
    }
    throw new Error('did not come');
  }

  arrived(method, pattern) {
    return this.until(() => this.telegram.of(method).findLast((body) => pattern.test(body.text ?? '')));
  }
}

test('the whole flow over HTTP: dark home, question, tap, survival, second box, return, home', async (t) => {
  const bench = await Bench.open(t);
  const { judge_key: key, lost } = await (await bench.call('/v1/key')).json();
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(lost, true);
  assert.equal((await bench.hello()).lost, true);

  const first = await bench.setup();
  assert.equal(first.status, 200);
  assert.deepEqual(openGrant(first.body.grant, key), {
    number: 1,
    kind: 'home',
    server_key: bench.home.public,
    issued_at: T0,
    not_after: 0
  });
  const [hook] = await bench.until(() => bench.telegram.of('setWebhook').length && bench.telegram.of('setWebhook'));
  assert.equal(hook.url, 'https://judge.example/v1/telegram');
  assert.match(hook.secret_token, /^[0-9a-f]{32}$/);

  await bench.minutes(5);
  const question = await bench.arrived('sendMessage', /With no reply, survival/);
  assert.equal(question.chat_id, '42');
  assert.match(question.text, /3 minutes ago/);

  assert.deepEqual(await bench.press(bench.button('Turn on now')), { status: 200, body: {} });
  await bench.arrived('sendMessage', /Survival mode is on/);
  assert.equal(bench.telegram.of('answerCallbackQuery').at(-1).text, 'Done.');
  await bench.go(60);
  const network = await bench.watch();
  assert.deepEqual(openGrant(network.grant, key), {
    number: 2,
    kind: 'network',
    server_key: bench.standin.public,
    issued_at: bench.at,
    not_after: bench.at + 3600
  });
  assert.deepEqual([network.share_network, network.share_people], ['c'.repeat(64), null]);

  await bench.press(bench.button('Block devices or users'));
  const people = await bench.watch({ last: 1 });
  assert.equal(openGrant(people.grant, key).kind, 'people');
  assert.equal(people.share_people, 'd'.repeat(64));

  const read = { number: 2, up_to: 1 };
  assert.equal((await bench.hello({ number: 2, up_to: 0 })).phase, 'survival');
  const back = await bench.hello(read);
  assert.deepEqual([back.phase, back.back_at, back.commands], ['return', bench.at + 300, false]);
  await bench.arrived('sendMessage', /takes back control in 5 minutes/);
  await bench.minutes(5, { home: read, standin: { last: 1 } });
  const stop = await bench.watch({ last: 1 });
  assert.deepEqual([stop.phase, stop.stop, stop.grant], ['closing', true, null]);
  await bench.watch({ last: 1, stopped: 2 });
  const end = await bench.hello(read);
  assert.deepEqual([end.phase, end.commands, end.number, end.unread], ['home', true, 3, null]);
  assert.equal(openGrant(end.grant, key).kind, 'home');
  await bench.arrived('sendMessage', /primary server has taken back control/);
});

test('refused: a counter seen before, a wrong signature, another type, another sender, a stranger', async (t) => {
  const bench = await Bench.open(t);
  await bench.setup();
  const hello = { from: 'home', counter: T0 * 1000 + 50, event: 'hello', number: 1, read: null };
  const good = envelope(bench.home, hello);
  assert.equal((await bench.post('/v1/request', good)).status, 200);
  const again = await bench.post('/v1/request', good);
  assert.deepEqual([again.status, again.body.error], [409, 'counter']);

  const next = { ...hello, counter: hello.counter + 1 };
  const changed = { ...envelope(bench.home, next), payload: good.payload };
  const wrong = [
    changed,
    envelope(bench.home, next, 'grant'),
    envelope(bench.standin, next),
    envelope(identity(), next),
    { ...good, signature: 'x' },
    { ...good, payload: '%%%' },
    {}
  ];
  for (const body of wrong) {
    const { status, body: answer } = await bench.post('/v1/request', body);
    assert.deepEqual([status, answer], [401, { error: 'bad_signature' }]);
  }
  assert.equal((await bench.post('/v1/request', 'no json')).status, 400);
  assert.equal((await bench.post('/v1/request', envelope(bench.home, next))).status, 200);
});

test('refused: other paths and methods, and bodies that are too long, also without a length in front', async (t) => {
  const bench = await Bench.open(t);
  await bench.setup();
  assert.equal((await bench.call('/')).status, 404);
  assert.equal((await bench.call('/constructor')).status, 404);
  assert.equal((await bench.call('/v1/request')).status, 405);
  assert.equal((await bench.post('/v1/request', 'x'.repeat(9000))).status, 413);
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 9; i += 1) controller.enqueue(new Uint8Array(1000));
      controller.close();
    }
  });
  assert.equal((await bench.call('/v1/request', { method: 'POST', body, duplex: 'half' })).status, 413);
});

test('Telegram: a wrong secret is refused, an old button and a press from somebody else do nothing', async (t) => {
  const bench = await Bench.open(t);
  await bench.setup();
  await bench.until(() => bench.telegram.of('setWebhook').length);
  await bench.minutes(5);
  await bench.arrived('sendMessage', /With no reply, survival/);
  const now = bench.button('Turn on now');

  assert.equal((await bench.press(now, { secret: 'wrong' })).status, 401);
  assert.equal((await bench.press(now, { secret: '' })).status, 401);
  assert.equal((await bench.press(now, { from: 43 })).status, 200);
  assert.equal((await bench.watch()).phase, 'question');
  assert.equal(bench.telegram.of('answerCallbackQuery').length, 0);

  assert.equal((await bench.hello()).phase, 'home');
  const edit = await bench.arrived('editMessageText', /is responding again/);
  assert.deepEqual(edit.reply_markup, { inline_keyboard: [] });
  await bench.press(now);
  await bench.until(() => bench.telegram.of('answerCallbackQuery').length);
  assert.equal(bench.telegram.of('answerCallbackQuery')[0].text, 'This button is no longer valid.');
  assert.equal((await bench.watch()).phase, 'home');
});

test('a tap and a hello at the same time: one of the two orders, never both', async (t) => {
  const bench = await Bench.open(t);
  await bench.setup();
  await bench.minutes(5);
  await bench.arrived('sendMessage', /With no reply, survival/);
  const id = bench.button('Turn on now');
  await Promise.all([bench.press(id), bench.hello(), bench.press(id)]);
  const { phase, number } = await bench.watch();
  assert.ok((phase === 'home' && number === 1) || (phase === 'survival' && number === 2), `${phase} ${number}`);
});

test('Telegram down: survival comes all the same, and later only what is still true is written', async (t) => {
  const bench = await Bench.open(t);
  await bench.setup();
  await bench.until(() => bench.telegram.of('setWebhook').length);
  bench.telegram.down = true;
  await bench.minutes(11);
  assert.equal((await bench.watch()).phase, 'survival');
  bench.telegram.down = false;
  bench.telegram.calls = [];
  await bench.minutes(1);
  await bench.arrived('sendMessage', /Survival mode is on/);
  assert.equal(bench.telegram.of('sendMessage').length, 1);
});

test('the webhook is tried again until Telegram takes it', async (t) => {
  const bench = await Bench.open(t);
  bench.telegram.down = true;
  await bench.setup();
  await bench.minutes(1);
  bench.telegram.down = false;
  await bench.minutes(2);
  assert.equal(bench.telegram.of('setWebhook').length, 1);
});

test('a restart keeps state, key and counters, and the alarm goes on', async (t) => {
  const bench = await Bench.open(t);
  const { judge_key: key } = await (await bench.call('/v1/key')).json();
  await bench.setup();
  await bench.until(() => bench.telegram.of('setWebhook').length);
  await bench.minutes(5);
  await bench.arrived('sendMessage', /With no reply, survival/);
  await bench.press(bench.button('Turn on now'));
  assert.equal((await bench.watch()).number, 2);

  await bench.worker.dispose();
  await bench.start();
  assert.deepEqual(await (await bench.call('/v1/key')).json(), { judge_key: key, lost: false });
  const old = envelope(bench.standin, { from: 'standin', counter: bench.counter, event: 'watch' });
  assert.equal((await bench.post('/v1/request', old)).body.error, 'counter');
  const answer = await bench.watch();
  assert.deepEqual([answer.phase, openGrant(answer.grant, key).number], ['survival', 2]);
  assert.ok(await (await bench.call('/test/alarm')).json());
});

test('an old recorded setup does not count at a judge that has lost its storage', async (t) => {
  const bench = await Bench.open(t);
  const challenge = await bench.challenge();
  const send = bench.send.bind(bench);
  let recorded;
  bench.send = (who, payload) => {
    recorded = envelope(bench[who], { from: who, counter: ++bench.counter, ...payload });
    return bench.post('/v1/request', recorded);
  };
  assert.equal((await bench.setup({}, challenge)).status, 200);
  bench.send = send;
  assert.equal((await bench.post('/v1/request', recorded)).body.error, 'counter');

  await bench.worker.dispose();
  await rm(bench.folder, { recursive: true });
  await bench.start();
  assert.equal((await (await bench.call('/v1/key')).json()).lost, true);
  const refused = await bench.post('/v1/request', recorded);
  assert.deepEqual([refused.status, refused.body.error], [409, 'challenge']);

  // The new challenge outlives a restart, and is good for one setup.
  await bench.worker.dispose();
  await bench.start();
  assert.equal(await bench.challenge(), refused.body.challenge);
  assert.equal((await bench.setup({}, refused.body.challenge)).status, 200);
  assert.equal((await (await bench.call('/v1/key')).json()).lost, false);
});

test('off: the webhook goes, then the token and the alarm; nothing is asked, and a new setup works', async (t) => {
  const bench = await Bench.open(t);
  await bench.setup();
  await bench.until(() => bench.telegram.of('setWebhook').length);
  const { secret } = bench;
  bench.telegram.down = true;
  const answer = await bench.send('home', { event: 'off', number: 1 });
  assert.deepEqual([answer.status, answer.body.phase], [200, 'home']);
  assert.equal((await bench.update({ message: { text: '/status' } }, secret)).status, 401);
  const kept = async () => (await bench.call('/test/state')).text();
  await bench.minutes(1);
  assert.ok((await kept()).includes(TOKEN));

  bench.telegram.down = false;
  await bench.minutes(1);
  await bench.until(() => bench.telegram.of('deleteWebhook').length);
  assert.ok(!(await kept()).includes(TOKEN));
  await (await bench.call('/test/ring')).arrayBuffer();
  assert.equal(await (await bench.call('/test/alarm')).json(), null);
  await bench.minutes(8);
  assert.equal((await bench.watch()).phase, 'home');
  assert.equal(bench.telegram.of('sendMessage').length, 0);

  assert.equal((await bench.setup()).status, 200);
  assert.ok(await (await bench.call('/test/alarm')).json());
  await bench.minutes(5);
  await bench.arrived('sendMessage', /With no reply, survival/);
});

test('a quiet minute writes three rows, one for each event', async (t) => {
  const bench = await Bench.open(t);
  const written = async () => (await bench.call('/test/rows')).json();
  await bench.setup();
  await bench.until(() => bench.telegram.of('setWebhook').length);
  await bench.minutes(1, { home: null });
  const before = await written();
  await bench.minutes(10, { home: null });
  assert.equal((await written()) - before, 30);
});

test('without the key of home nothing answers', async (t) => {
  const bench = await Bench.open(t);
  await bench.worker.dispose();
  await bench.start({ HOME_KEY: '' });
  assert.deepEqual([(await bench.setup()).status, (await bench.call('/v1/key')).status], [503, 503]);
});

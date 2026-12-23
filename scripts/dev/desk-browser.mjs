// The browser of test-desk.py: reads one JSON command a line, answers with one line. Usage: desk-browser.mjs <address>
import { createRequire } from 'node:module';
import readline from 'node:readline';

const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch();
const page = await (await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 860 } })).newPage();
const problems = [];
page.on('pageerror', (e) => problems.push(String(e)));
// noVNC warns that it is not on https; what it would need that for (its own sign-ins, the clipboard) is not used here.
const expected = (m) => /favicon/.test(m.location().url) || /requires a secure context/.test(m.text());
page.on('console', (m) => { if (m.type() === 'error' && !expected(m)) problems.push(m.text()); });
let frames = [];
page.on('websocket', (ws) => {
  frames = [];
  ws.on('framereceived', ({ payload }) => frames.push(Buffer.from(payload)));
});
// The page keeps its socket to itself; a watcher who goes around the page has it.
await page.addInitScript(() => {
  window.WebSocket = new Proxy(WebSocket, { construct: (Real, a) => (window.socket = new Real(...a)) });
});
await page.goto(process.argv[2]);

const text = () => page.locator('#text').innerText();
const over = async () => { await page.locator('#connect').waitFor({ timeout: 15000 }); return text(); };
const commands = {
  reload: () => page.reload(),
  async connect({ wait }) {
    await page.locator('#connect').click();
    if (wait === undefined) { await page.waitForTimeout(300); return over(); }
    if (wait) await page.getByText(wait).waitFor({ timeout: 10000 });
    return null;
  },
  ended: over,
  // How many different colours a grid of points of the picture has: an empty screen has one.
  async seen() {
    await page.locator('#screen canvas').waitFor({ timeout: 15000 });
    const colours = () => page.locator('#screen canvas').evaluate((c) => {
      const { data } = c.getContext('2d').getImageData(0, 0, c.width, c.height);
      const seen = new Set();
      for (let i = 0; i < data.length; i += 4) seen.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
      return seen.size;
    });
    for (let i = 0; i < 50 && (await colours()) <= 20; i += 1) await page.waitForTimeout(100);
    return colours();
  },
  mode: () => page.locator('#mode').innerText(),
  async type({ text: what, force }) {
    if (force) {
      await page.evaluate((s) => {
        for (const c of s) for (const down of [1, 0]) {
          // Enter is 0xff0d: with it the program that is typed into would show the line.
          window.socket.send(new Uint8Array([4, down, 0, 0, 0, 0, ...(c === '\n' ? [0xff, 0x0d] : [0, c.charCodeAt(0)])]));
        }
      }, what);
    } else {
      await page.locator('#screen canvas').focus();
      await page.keyboard.type(what, { delay: 20 });
    }
  },
  // A phone gives the page text and no keys: insertText does the same. The last letter is then taken away.
  async 'type like a phone'({ text: what }) {
    await page.locator('#keyboard').click();
    await page.keyboard.insertText(what);
    await page.evaluate(() => document.execCommand('delete'));
    await page.keyboard.insertText('\n');
  },
  press: ({ key }) => page.keyboard.press(key),
  received: ({ text: what }) => Buffer.concat(frames).includes(what),
  async alive() {
    const count = frames.length;
    await page.mouse.move(200 + Math.random() * 600, 200 + Math.random() * 400);
    await page.waitForTimeout(400);
    return frames.length > count;
  },
  phone: () => page.setViewportSize({ width: 390, height: 844 }),
  computer: () => page.setViewportSize({ width: 1280, height: 860 }),
  picture: ({ path }) => page.screenshot({ path }),
};

for await (const line of readline.createInterface({ input: process.stdin })) {
  const { do: name, ...values } = JSON.parse(line);
  let answer;
  try {
    answer = { value: (await commands[name](values)) ?? null };
    if (problems.length) answer = { error: problems.join('; ') };
  } catch (e) {
    answer = { error: `${e}; ${problems.join('; ')}` };
  }
  console.log(JSON.stringify(answer));
}
await browser.close();

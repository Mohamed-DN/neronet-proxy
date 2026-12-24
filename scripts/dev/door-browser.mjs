// A browser for scripts/dev/test-door.py: one line of JSON for a command on stdin, one for its answer on stdout. It trusts
// the authorities in the certificate store of its HOME and is told to overlook nothing.
import { createRequire } from 'node:module';
import readline from 'node:readline';

const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ args: ['--no-sandbox'] });
const context = await browser.newContext({ ignoreHTTPSErrors: false });
const pages = {};

const commands = {
  async open({ page, url }) {
    pages[page] ??= await context.newPage();
    const answer = await pages[page].goto(url, { timeout: 15000 });
    const security = await answer.securityDetails();
    return { status: answer.status(), text: await pages[page].innerText('body'), issuer: security?.issuer };
  },
  // `code` is the body of an async function that runs in the page.
  run: ({ page, code }) => pages[page].evaluate(`(async () => { ${code} })()`)
};

for await (const line of readline.createInterface({ input: process.stdin })) {
  const { do: name, ...values } = JSON.parse(line);
  let answer;
  try {
    answer = { value: (await commands[name](values)) ?? null };
  } catch (error) {
    answer = { error: String(error.message).split('\n')[0] };
  }
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}
await browser.close();

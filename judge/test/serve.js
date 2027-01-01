/** The judge as it is, on an address of this machine, for scripts/dev/test-survival.py. What it remembers is in --folder. */
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { Miniflare } from 'miniflare';

const names = ['folder', 'host', 'port', 'cert', 'key', 'home-key', 'telegram'];
const { values } = parseArgs({ options: Object.fromEntries(names.map((name) => [name, { type: 'string' }])) });
const text = (value) => ({ type: 'text', value });
const read = (name) => readFile(new URL(`../${name}`, import.meta.url), 'utf8');
const files = ['src/worker.js', 'src/rules.js', 'src/texts.js'];
const modules = Object.fromEntries(
  await Promise.all(files.map(async (name) => [name, { type: 'esm', contents: await read(name) }]))
);

const judge = new Miniflare({
  telemetry: { enabled: false },
  host: values.host,
  port: Number(values.port),
  https: true,
  httpsKey: await readFile(values.key, 'utf8'),
  httpsCert: await readFile(values.cert, 'utf8'),
  resourcePersistencePath: values.folder,
  workers: [
    {
      config: {
        name: 'judge',
        compatibilityDate: '2026-12-01',
        manifest: { mainModule: 'src/worker.js', modulesRoot: values.folder, modules },
        env: {
          JUDGE: { type: 'durable-object', worker: 'judge', exportName: 'Judge' },
          HOME_KEY: text(values['home-key']),
          TELEGRAM_BASE: text(values.telegram)
        },
        exports: { Judge: { type: 'durable-object', storage: 'sqlite' } }
      }
    }
  ]
});
await judge.ready;
console.log('the judge listens');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => judge.dispose().then(() => process.exit()));

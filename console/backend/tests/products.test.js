// The names of the products are shown from one list (utils/products.json), so that another name is one line.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PRODUCTS, shown } = require('../utils/products');

const ROOT = path.join(__dirname, '..');

/** What is not for people to read, or has to stay as it was written: records, certificates, what other programs match. */
const KEEPS = {
  'server.js': 'the program log',
  'db/seed.js': 'a first entry of the log',
  'routes/drop.js': 'sentences of the log',
  'services/ProviderGroups.js': 'sentences of the log',
  'services/PrometheusService.js': 'a comment for Prometheus',
  'services/SiemExporter.js': 'the fields that a SIEM matches',
  'services/DeSec.js': 'the name of a token at deSEC',
  'services/InternalCAService.js': 'the name inside certificates that exist',
  'services/NameLists.js': 'a comment in a file for devices',
  'ws/topologyServer.js': 'a greeting that no page shows',
  'utils/crypto.js': 'a comment in a profile'
};

/** Everything in them goes through `shown`, which is looked at below. */
const WORDS_OF_CHATS = ['services/alertWords.js', 'services/commandWords.js'];

describe('the names of the products', () => {
  it('are the same in the server and in the pages', () => {
    assert.deepEqual(PRODUCTS, JSON.parse(fs.readFileSync(path.join(ROOT, '../frontend/src/products.json'), 'utf8')));
  });

  it('change in a sentence and nowhere else', () => {
    const before = { ...PRODUCTS };
    try {
      PRODUCTS.NeroNet = 'Other';
      assert.equal(
        shown('Open NeroNet. X-NeroNet-Browser, NeroNet-Device, neronet_x'),
        'Open Other. X-NeroNet-Browser, NeroNet-Device, neronet_x'
      );
      const { wordsOf, KINDS } = require('../services/alertWords');
      for (const kind of KINDS) {
        for (const language of ['en', 'it']) {
          const { title, body } = wordsOf({ kind, from: 0, to: 0 }, language, 'UTC');
          assert.ok(!`${title} ${body}`.includes('NeroNet'), `${kind} ${language}`);
        }
      }
      const commands = require.resolve('../services/commandWords');
      delete require.cache[commands];
      const said = (one) =>
        typeof one === 'function' ? one('x') : typeof one === 'string' ? one : Object.values(one).map(said).join(' ');
      const all = said(require('../services/commandWords').WORDS);
      delete require.cache[commands];
      assert.ok(all.includes('Open Other') || all.includes('open Other'));
      assert.ok(!all.includes('NeroNet'));
    } finally {
      Object.assign(PRODUCTS, before);
    }
  });

  it('are not written by hand in a text for people', () => {
    const found = [];
    for (const dir of ['', 'services', 'routes', 'utils', 'middleware', 'ws', 'db']) {
      for (const file of fs.readdirSync(path.join(ROOT, dir)).filter((name) => name.endsWith('.js'))) {
        const name = path.posix.join(dir, file);
        if (KEEPS[name] || name === 'utils/products.js' || WORDS_OF_CHATS.includes(name)) continue;
        const code = fs
          .readFileSync(path.join(ROOT, name), 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/(^|\s)(\/\/|--).*$/gm, '')
          .replace(/shown\(\s*'[^']*'\s*\)/g, '')
          .replace(/PRODUCTS\.\w+/g, '');
        for (const [line] of code.matchAll(/.*(?<![\w-])Nero(?:Net|ID|FS|Drop)(?![\w-]).*/g))
          found.push(`${name}: ${line.trim()}`);
      }
    }
    assert.deepEqual(found, []);
  });
});

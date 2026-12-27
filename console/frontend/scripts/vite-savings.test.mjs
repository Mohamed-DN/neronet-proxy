import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fill, namesOf, shown, textsOf, thirdPartyNotices, unkeyedIcons } from './vite-savings.mjs';

test('each licence banner of a library is written once', () => {
  const plugin = thirdPartyNotices();
  const banner = '/**\n * @license lib - ISC\n */';
  plugin.transform(`${banner}\n/* a note */ export const a = 1;`, '/x/node_modules/lib/a.js');
  plugin.transform(`${banner}\nexport const b = 2;`, '/x/node_modules/lib/b.js');
  plugin.transform('/* @license ours */', '/x/src/c.ts');
  const files = [];
  plugin.generateBundle.call({ emitFile: (file) => files.push(file) });
  assert.deepEqual(
    files.map((f) => [f.fileName, f.source]),
    [['third-party-notices.txt', `${banner}\n`]]
  );
});

test('the icons of lucide lose their keys and keep their drawing', () => {
  const file = new URL('../node_modules/lucide-react/dist/esm/icons/search.js', import.meta.url);
  const source = fs.readFileSync(file, 'utf8');
  assert.match(source, /key: "/);
  const { code } = unkeyedIcons().transform(source, file.pathname);
  assert.doesNotMatch(code, /key: "/);
  assert.match(code, /d: "m21 21-4\.3-4\.3" }/);
  assert.equal(unkeyedIcons().transform(source, '/x/src/a.js'), null);
});

const dir = new URL('../src/i18n/locales/', import.meta.url);
const read = (language, area) => JSON.parse(fs.readFileSync(new URL(`${language}/${area}`, dir), 'utf8'));

test('namesOnce gives every text file back as it was', () => {
  for (const area of fs.readdirSync(new URL('en/', dir))) {
    const names = namesOf(read('en', area));
    for (const language of ['en', 'it']) {
      const texts = read(language, area);
      assert.deepEqual(fill(names, textsOf(names, texts, area)), texts, `${language}/${area}`);
    }
  }
});

test('namesOnce stops the build for a name that only one language has', () => {
  const names = namesOf({ a: 'x', b: { c: 'y' } });
  assert.throws(() => textsOf(names, { a: 'x', b: {} }, 'it/x'), /it\/x\.b: not the same names/);
  assert.throws(() => textsOf(names, { a: 'x', b: { d: 'y' } }, 'it/x'), /it\/x\.b\.c: not a text/);
  assert.throws(() => textsOf(names, { a: {}, b: { c: 'y' } }, 'it/x'), /it\/x\.a: not a text/);
});

test('another name of a product reaches every text, and nothing that machines read', () => {
  const products = { NeroNet: 'Uno', NeroID: 'Due', NeroFS: 'Tre', NeroDrop: 'Quattro' };
  const old = /Nero(Net|ID|FS|Drop)/;
  for (const language of ['en', 'it']) {
    for (const area of fs.readdirSync(new URL(`${language}/`, dir))) {
      const texts = read(language, area);
      for (const text of textsOf(namesOf(texts), texts, area)) assert.doesNotMatch(String(shown(text, products)), old);
    }
  }
  for (const file of ['public/manifest.webmanifest', 'public/offline.html', 'index.html']) {
    const text = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(shown(text, products).replace(/<!--[\s\S]*?-->/g, ''), old, file);
  }
  assert.equal(
    shown('X-NeroNet-Browser NeroNet-Device neronet_theme', products),
    'X-NeroNet-Browser NeroNet-Device neronet_theme'
  );
});

test('no page has the name of a product written by hand in its code', () => {
  const src = new URL('../src/', import.meta.url);
  const found = fs
    .readdirSync(src, { recursive: true })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.|(^|\/)test\//.test(file))
    .filter((file) => {
      const code = fs.readFileSync(new URL(file, src), 'utf8');
      const said = code
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|\s)\/\/.*$/gm, '')
        .replace(/products\.\w+/g, '')
        // The word before a ticket, which the server reads.
        .replace(/Authorization: `NeroDrop /g, '');
      return /(?<![\w-])Nero(Net|ID|FS|Drop)(?![\w-])/.test(said);
    });
  assert.deepEqual(found, []);
});

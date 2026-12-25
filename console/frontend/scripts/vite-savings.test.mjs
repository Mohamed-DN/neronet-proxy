import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { thirdPartyNotices, unkeyedIcons } from './vite-savings.mjs';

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

// Two build steps that send fewer bytes for the same console.

// The licence banners of the libraries. Left in the code, the same banner travels
// once for every module (lucide: once per icon), 4 kB gzip in all.
const BANNER = /\/\*[\s\S]*?\*\//g;

/**
 * Collects each different banner once into third-party-notices.txt, which is
 * served beside the app. Goes with `esbuild.legalComments: 'none'`.
 */
export function thirdPartyNotices() {
  const banners = new Set();
  return {
    name: 'third-party-notices',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      if (!id.includes('node_modules')) return null;
      for (const [comment] of code.matchAll(BANNER)) {
        if (/^\/\*!|@license|@preserve/.test(comment)) banners.add(comment);
      }
      return null;
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'third-party-notices.txt',
        source: [...banners].sort().join('\n\n') + '\n'
      });
    }
  };
}

/**
 * lucide gives every path of every icon a random React key. The paths of an icon
 * never move, so React needs none, and random text does not compress.
 */
export function unkeyedIcons() {
  return {
    name: 'unkeyed-icons',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      if (!id.includes('lucide-react/dist/esm/icons/')) return null;
      return { code: code.replace(/,\s*key:\s*"\w+"/g, ''), map: null };
    }
  };
}

/**
 * A text for people, with the products by the names that are shown (src/products.json). The texts are written with the names
 * that the code keeps for good. Headers and notes such as X-NeroNet-… are not for people.
 */
export const shown = (text, products) =>
  typeof text === 'string'
    ? text.replace(/(?<![\w-])Nero(?:Net|ID|FS|Drop)(?![\w-])/g, (name) => products[name] ?? name)
    : text;

/** The same for the files that go out as they are, and for index.html. */
export function productNames(products, { readFile, writeFile }) {
  let outDir;
  return {
    name: 'product-names',
    apply: 'build',
    configResolved(config) {
      outDir = `${config.root}/${config.build.outDir}`;
      if (config.build.outDir.startsWith('/')) outDir = config.build.outDir;
    },
    transformIndexHtml: (html) => shown(html, products),
    closeBundle() {
      for (const file of ['manifest.webmanifest', 'offline.html', 'sw.js']) {
        writeFile(`${outDir}/${file}`, shown(readFile(`${outDir}/${file}`, 'utf8'), products));
      }
    }
  };
}

const TEXTS = /\/locales\/(\w+)\/(\w+)\.json$/;
const SHARED = '\0texts/';

const isGroup = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The names of a text file, with 0 where a text goes. */
export const namesOf = (texts) =>
  isGroup(texts) ? Object.fromEntries(Object.entries(texts).map(([name, value]) => [name, namesOf(value)])) : 0;

/** The texts alone, in the order of `names`. A text without a name, or a name without a text, stops the build. */
export function textsOf(names, texts, where) {
  if (names === 0) {
    if (texts === undefined || isGroup(texts)) throw new Error(`${where}: not a text`);
    return [texts];
  }
  if (!isGroup(texts) || Object.keys(texts).length !== Object.keys(names).length) {
    throw new Error(`${where}: not the same names as in English`);
  }
  return Object.keys(names).flatMap((name) => textsOf(names[name], texts[name], `${where}.${name}`));
}

/** Puts them together again. Its source goes into the app as it stands. */
export function fill(names, texts) {
  let next = 0;
  const put = (at) =>
    at === 0 ? texts[next++] : Object.fromEntries(Object.entries(at).map(([name, below]) => [name, put(below)]));
  return put(names);
}

/**
 * Every language has the same names (parity.test.ts), and each file of texts carried them all. They travel once now, and
 * texts without names between them compress better.
 */
export function namesOnce(readFile, products = {}) {
  const read = (language, area, dir) => JSON.parse(readFile(`${dir}/${language}/${area}.json`, 'utf8'));
  let dir;
  return {
    name: 'names-once',
    apply: 'build',
    enforce: 'pre',
    async resolveId(source, importer) {
      if (source.startsWith(SHARED)) return source;
      const match = source.match(TEXTS);
      if (!match) return null;
      const file = await this.resolve(source, importer, { skipSelf: true });
      dir = file.id.replace(TEXTS, '/locales');
      return `${SHARED}${match[1]}/${match[2]}`;
    },
    load(id) {
      if (!id.startsWith(SHARED)) return null;
      const [language, area] = id.slice(SHARED.length).split('/');
      if (language === 'fill') return `export default ${fill}`;
      const names = namesOf(read('en', area, dir));
      if (language === 'names') return `export default ${JSON.stringify(names)}`;
      this.addWatchFile(`${dir}/${language}/${area}.json`);
      const texts = textsOf(names, read(language, area, dir), `${language}/${area}`).map((text) =>
        shown(text, products)
      );
      return [
        `import fill from ${JSON.stringify(`${SHARED}fill`)}`,
        `import names from ${JSON.stringify(`${SHARED}names/${area}`)}`,
        `export default fill(names, ${JSON.stringify(texts)})`
      ].join('\n');
    }
  };
}

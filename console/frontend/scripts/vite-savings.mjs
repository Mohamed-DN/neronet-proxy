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

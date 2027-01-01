import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import products from './src/products.json' with { type: 'json' };
import { namesOnce, productNames, thirdPartyNotices } from './scripts/vite-savings.mjs';

/*
 * The dev proxy pointed at 127.0.0.1:8082 while the stack that `scripts/dev/stack.sh`
 * brings up publishes the control plane on 127.0.0.1:8081, so `npm run dev` against
 * the documented stack proxied to a closed port and every request failed. The target
 * now defaults to the port the stack publishes and is overridable, because a
 * developer running with NERONET_PORT_OFFSET has the API somewhere else. The dev
 * server itself moves off 8081 for the same reason: it cannot listen on the port it
 * proxies to.
 */
const apiTarget = process.env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:8081';

/** Names the service worker's cache after the offline page it holds (see public/sw.js). */
function offlinePageVersion() {
  let outDir;
  return {
    name: 'offline-page-version',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const worker = resolve(outDir, 'sw.js');
      const source = readFileSync(worker, 'utf8');
      if (!source.includes("'neronet-offline-dev'")) throw new Error('sw.js has no cache name to replace');
      const page = readFileSync(resolve(outDir, 'offline.html'));
      const hash = createHash('sha256').update(page).digest('hex').slice(0, 12);
      writeFileSync(worker, source.replace("'neronet-offline-dev'", `'neronet-offline-${hash}'`));
    }
  };
}

export default defineConfig({
  // The names first: the cache of the offline page is named after what it says.
  plugins: [
    react(),
    productNames(products, { readFile: readFileSync, writeFile: writeFileSync }),
    offlinePageVersion(),
    thirdPartyNotices(),
    namesOnce(readFileSync, products)
  ],
  // Their text is in third-party-notices.txt (scripts/vite-savings.mjs).
  esbuild: { legalComments: 'none' },
  /*
   * Spelled out because Vitest 3 on Vite 6 resolved `react-router` to its CommonJS
   * build (the `node` condition) while `react-router/dom`, imported then, resolved to the ES build.
   * The two builds keep separate copies of the router context, so every <Link>
   * under a RouterProvider threw "basename of useContext(...) is null". With the
   * `module` condition first, both entry points use the ES build, as the bundler does.
   */
  resolve: { conditions: ['module', 'browser', 'development|production'] },
  server: {
    host: '127.0.0.1',
    port: Number(process.env.VITE_DEV_PORT || 5173),
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true,
        secure: false
      },
      // The live-update channel. Without ws:true the upgrade is answered with the
      // index document and the socket never opens in development.
      '/ws': {
        target: apiTarget,
        changeOrigin: true,
        secure: false,
        ws: true
      }
    }
  },
  // Only the whole file is ever imported. With names, every text file listed each of its keys twice more. Written as an
  // object and not as text for JSON.parse, whose quotes around every key cost 0.9 kB gzip in all.
  json: { namedExports: false, stringify: false },
  build: {
    outDir: 'dist',
    /*
     * The first versions with private methods in classes (autumn 2021). Older ones made every
     * private field of react-query and the router a helper call, 5.4 kB gzip in all, and could
     * not draw the maps anyway: those use Array.at (Chrome 92, Firefox 90, Safari 15.4).
     */
    target: ['chrome94', 'edge94', 'firefox93', 'safari15'],
    // Two passes of terser send 9 kB gzip less than esbuild's minifier, for a build some seconds longer.
    minify: 'terser',
    // A function that is only called is not copied to where it is called (inline: 1): 0.6 kB gzip less in all.
    terserOptions: {
      module: true,
      ecma: 2021,
      compress: { passes: 2, inline: 1 },
      // Vite asks by default for the workarounds of Safari 10, older than any browser in the target.
      mangle: { safari10: false },
      format: { comments: false }
    },
    /*
     * Fetches ahead of time what a page needs, for Firefox before 115 and Safari before 17. Without it they fetch the same
     * files a moment later.
     */
    modulePreload: { polyfill: false },
    manifest: true,
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      output: {
        // The hash alone. Every import between two chunks, and the list of what a page needs, repeats the file names, and
        // the names of the source files made them 3.6 kB gzip longer in all.
        // Seven letters are the fewest that Rollup takes for this many files.
        chunkFileNames: 'assets/[hash:7].js',
        // A file smaller than this goes in with another that loads beside it: each one has imports of its own and nothing to
        // compress against. 13 kB gzip less in all, for 19 kB more on the first visit to the portal and 10 kB more with the
        // sign-in form.
        experimentalMinChunkSize: 6000,
        /*
         * React and the icons, which the sign-in form needs anyway, in one file. Left
         * to Rollup each icon that two pages share became a file of its own, with its
         * own imports and nothing to compress against: 7 kB gzip in all.
         *
         * Only name a package here when every one of its parts may arrive with the
         * sign-in form. A manual chunk also takes what the package depends on:
         * `recharts_vendor: ['recharts']` once put React there, and 151 kB of charting
         * arrived with the form.
         */
        manualChunks: (id) =>
          /node_modules\/(react|react-dom|scheduler)\//.test(id) || /src\/ui\/(icons|cn)\.tsx?$/.test(id)
            ? 'vendor'
            : undefined
      }
    }
    /*
     * Every page is behind a dynamic import, which is enough for Rollup to give
     * each one its own chunk and to hoist what several pages share into a chunk
     * that loads with the first of them. three reaches only the topology route
     * and recharts only the pages that draw charts.
     */
  },
  test: {
    // The service tests are written against node:test and keep running under
    // `node --test`; vitest owns the primitives and everything else in
    // TypeScript. Splitting on the extension keeps the two runners apart.
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    restoreMocks: true
  }
});

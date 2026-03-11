import { build } from 'esbuild';

await build({
  entryPoints: ['renderer-src.js'],
  bundle: true,
  outfile: 'renderer.js',
  format: 'iife',
  platform: 'browser',
  target: ['chrome126'],
  external: ['electron', 'node:path'],
  banner: {
    js: 'const require = globalThis.require || window.require;'
  },
  sourcemap: false,
  minify: false,
  logLevel: 'info'
});

import { copyFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const result = await Bun.build({
  entrypoints: ['index', 'rendezvous', 'mediaRoom'].map((name) => fileURLToPath(new URL(`./src/${name}.ts`, import.meta.url))),
  outdir: fileURLToPath(new URL('./dist', import.meta.url)),
  naming: '[name].js',
  target: 'browser',
});
if (!result.success) throw new AggregateError(result.logs, 'peer-media build failed');
await rename(new URL('./dist/index.js', import.meta.url), new URL('./dist/peer-media.js', import.meta.url));
await copyFile(new URL(import.meta.resolve('webtorrent/dist/sw.min.js')), new URL('./dist/webtorrent-sw.js', import.meta.url));

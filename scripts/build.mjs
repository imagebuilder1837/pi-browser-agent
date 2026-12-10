import { cp, copyFile, mkdir, rm } from 'node:fs/promises';
import { build } from 'esbuild';

await rm('dist', { recursive: true, force: true });
await cp('extension', 'dist', { recursive: true });
await build({
  entryPoints: {
    'service-worker': 'src/service-worker.ts',
    offscreen: 'src/offscreen.ts',
    settings: 'src/ui/settings.ts',
    'side-panel': 'src/ui/side-panel.ts',
    'codemode-worker': 'src/codemode/worker.ts',
  },
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'chrome138',
  minify: true,
  outdir: 'dist',
});
await copyFile('node_modules/quickjs-wasi/quickjs.wasm', 'dist/quickjs.wasm');
await mkdir('dist/licenses');
await Promise.all([
  copyFile('LICENSE', 'dist/licenses/pi-browser-agent.txt'),
  copyFile('node_modules/quickjs-wasi/LICENSE', 'dist/licenses/quickjs-wasi.txt'),
  copyFile('node_modules/jose/LICENSE.md', 'dist/licenses/jose.md'),
]);

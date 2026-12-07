import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

const directory = resolve(process.argv[2] ?? 'dist/edge-acceptance');
await mkdir(directory, { recursive: true });
for (const file of ['offscreen.html', 'settings.html', 'side-panel.html', 'codemode-worker.js', 'quickjs.wasm']) {
  await copyFile(join('dist', file), join(directory, file));
}
const manifest = JSON.parse(await readFile('extension/manifest.json', 'utf8'));
manifest.name += ' (local browser tool fixtures)';
manifest.content_scripts = [{ matches: ['http://127.0.0.1/edge.html?foreground'], js: ['relay.js'] }];
await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest));
await writeFile(join(directory, 'relay.js'), `
  if (location.href === 'http://127.0.0.1:48719/edge.html?foreground')
    chrome.runtime.sendMessage('start-browser-tool-fixture').then(result => {
      if (result !== true) fetch('/edge-browser-tools-report', { method: 'POST', body: JSON.stringify({ error: result }) });
    });`);
await build({ bundle: true, format: 'esm', platform: 'browser', target: 'chrome138', minify: true, outdir: directory, entryPoints: {
  'service-worker': 'test/support/edge-browser-tools-service-worker.ts',
  offscreen: 'test/support/edge-browser-tools-offscreen.ts',
} });
const fixture = await readFile('fixtures/edge.html');
const server = createServer((request, response) => {
  if (request.method === 'GET' && request.url.startsWith('/edge.html?')) {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(fixture);
  } else if (request.method === 'POST' && request.url === '/edge-browser-tools-report') {
    let body = '';
    request.on('data', part => { body += part; if (body.length > 128_000) request.destroy(); });
    request.on('end', () => {
      const report = JSON.parse(body);
      console.log(JSON.stringify(report, null, 2));
      response.end('Recorded');
      process.exitCode = report.ok ? 0 : 1;
      server.close();
    });
  } else response.writeHead(404).end();
});
server.listen(48719, '127.0.0.1', () => {
  console.log(`Load the test extension from ${directory} using a disposable Edge profile.`);
  console.log('Open http://127.0.0.1:48719/edge.html?foreground and keep that window focused until the report.');
});

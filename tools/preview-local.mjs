import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { resolve, extname, relative } from 'node:path';
import { readInkRuntimeEntry } from './ink-runtime.mjs';

const root = resolve(import.meta.dirname, '..');
const studio = resolve(root, 'dist/studio-project');
const runtime = resolve(root, 'node_modules/@yodaos-pkg/ink');
const runtimeVersion = JSON.parse(await readFile(resolve(runtime, 'package.json'), 'utf8')).version;
const shell = await readFile(resolve(import.meta.dirname, 'preview-shell.html'), 'utf8');
const contentTypes = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.woff2': 'font/woff2' };

async function files(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) result.push(...await files(path));
    else result.push({ path: relative(studio, path).split('\\').join('/'), base64: (await readFile(path)).toString('base64') });
  }
  return result;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      const entries = await files(studio);
      const manifest = JSON.parse(await readFile(resolve(studio, 'app.json'), 'utf8'));
      const configuration = { mode: 'static', inkRuntimeVersion: `${runtimeVersion} (npm package)`, initialState: {
        appId: 'aiui-japanese-coach', sourceName: '日语学习助手', sourceKind: 'directory',
        title: '目で学ぶ · 日语学习助手', version: manifest.nativeVersion, files: entries,
      } };
      const encoded = JSON.stringify(configuration).replace(/</g, '\\u003c');
      const html = shell.replace('__AIUI_PREVIEW_CONFIG__', encoded)
        .replace(/Files: \d+/, `Files: ${entries.length}`).replace('Version: Unknown', `Version: ${manifest.nativeVersion}`);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    if (url.pathname.startsWith('/runtime/')) {
      const file = resolve(runtime, decodeURIComponent(url.pathname.slice('/runtime/'.length)));
      if (!file.startsWith(runtime + '/')) throw new Error('Invalid path');
      const body = file === resolve(runtime, 'index.js') ? await readInkRuntimeEntry(runtime) : await readFile(file);
      res.writeHead(200, { 'Content-Type': contentTypes[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    res.writeHead(404); res.end('Not found');
  } catch { res.writeHead(404); res.end('Not found'); }
});
server.listen(Number(process.env.AIUI_PREVIEW_PORT || 8788), '127.0.0.1', () => {
  console.log(`AIUI Ink npm ${runtimeVersion} 本地预览：http://127.0.0.1:${server.address().port}/`);
  console.log('使用官方 WASM 与本地兼容封装。源码修改后运行 npm run build，再刷新。');
});

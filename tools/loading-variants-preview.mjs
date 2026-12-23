import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { readInkRuntimeEntry } from './ink-runtime.mjs';

const root = resolve(import.meta.dirname, '..');
const project = resolve(root, 'design/loading-variants');
const runtime = resolve(root, 'node_modules/@yodaos-pkg/ink');
const variants = ['cards', 'scan', 'orbit', 'book'];
const mime = {'.js':'text/javascript', '.wasm':'application/wasm', '.json':'application/json', '.woff2':'font/woff2', '.png':'image/png'};
const paths = ['AGENTS.md', 'app.json', 'app.js', 'pages/index/index.ink'];
const embedStyle = `<style>
  html,body {margin:0!important;padding:0!important;width:480px!important;height:352px!important;min-height:0!important;background:#000!important;overflow:hidden!important;}
  .page,.layout,.preview-card,.preview-shell,.canvas-frame {margin:0!important;padding:0!important;width:480px!important;height:352px!important;border:0!important;border-radius:0!important;background:#000!important;box-shadow:none!important;display:block!important;}
  .hero,.sidebar,.controls-panel {display:none!important;}
  canvas {width:480px!important;height:352px!important;background:#000!important;}
</style>`;
const server = createServer(async (req,res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      res.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
      res.end(await readFile(resolve(root, 'tools/loading-variants-gallery.html'))); return;
    }
    if (url.pathname === '/variant') {
      const variant = variants.includes(url.searchParams.get('style')) ? url.searchParams.get('style') : 'cards';
      const entries = await Promise.all(paths.map(async path => {
        let body = await readFile(resolve(project,path));
        if (path.endsWith('.ink')) body = Buffer.from(body.toString().replace("variant: 'cards'", `variant: '${variant}'`));
        return {path,base64:body.toString('base64')};
      }));
      const config = {mode:'static',inkRuntimeVersion:'0.18.0',initialState:{appId:`loading-${variant}`,sourceName:'加载动画预览',sourceKind:'directory',title:'加载动画预览',version:'0.1.0',files:entries}};
      const shell = await readFile(resolve(root,'tools/preview-shell.html'),'utf8');
      const html = shell.replace('__AIUI_PREVIEW_CONFIG__',JSON.stringify(config).replace(/</g,'\\u003c'))
        .replace('</head>', embedStyle + '</head>')
        .replaceAll('currentCanvas.focus();', 'currentCanvas.focus({preventScroll:true});')
        .replace('        currentView = view;', '        currentView = view; window.__LOADING_VIEW__ = view;')
        .replace('      boot().catch', `      window.addEventListener('message', event => {
          if (event.origin !== location.origin || event.source !== window.parent || event.data?.type !== 'loading-preview-key') return;
          const code = event.data.code;
          if (!/^(Key[PRDUSG]|Digit[0-8])$/.test(code)) return;
          currentCanvas.dispatchEvent(new KeyboardEvent('keyup', {code,key:code,bubbles:true,cancelable:true}));
        });
      boot().catch`);
      res.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}); res.end(html); return;
    }
    if (url.pathname.startsWith('/runtime/')) {
      const file = resolve(runtime, decodeURIComponent(url.pathname.slice('/runtime/'.length)));
      if (!file.startsWith(runtime + '/')) throw Error('Invalid path');
      const body = file === resolve(runtime, 'index.js') ? await readInkRuntimeEntry(runtime) : await readFile(file);
      res.writeHead(200, {'Content-Type':mime[extname(file)] || 'application/octet-stream','Cache-Control':'no-store'}); res.end(body); return;
    }
    if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    res.writeHead(404); res.end('Not found');
  } catch { res.writeHead(404); res.end('Not found'); }
});
server.listen(Number(process.env.AIUI_LOADING_PREVIEW_PORT || 8793),'127.0.0.1',() => {
  console.log(`Loading motion gallery · official Ink 0.18.0 · http://127.0.0.1:${server.address().port}/`);
});

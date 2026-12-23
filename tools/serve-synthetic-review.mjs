import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { resolve, sep, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
export async function createReviewServer(directory) {
  const root = await realpath(directory);
  const allowed = { '.html': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.wav': 'audio/wav' };
  return createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405); res.end(); return; }
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
      if (path !== '/' && path !== '/index.html' && path !== '/review-data.json' && !/^\/assets\/(?:scene-\d+\.(?:png|jpe?g|webp)|(?:audio|diagnostic)-\d+\.wav)$/.test(path)) throw new Error('Unavailable');
      const file = await realpath(resolve(root, '.' + (path === '/' ? '/index.html' : path)));
      if (!file.startsWith(root + sep) || !allowed[extname(file)]) throw new Error('Unavailable');
      const data = await readFile(file);
      res.writeHead(200, { 'Content-Type': allowed[extname(file)], 'Content-Length': data.length });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), option = (flag, fallback) => args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback;
  const port = Number(option('--port', '8795'));
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid local port');
  const server = await createReviewServer(resolve(option('--directory', 'output/synthetic-review-0.8.0')));
  server.listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}/`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
}

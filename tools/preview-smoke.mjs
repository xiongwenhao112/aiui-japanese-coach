import { chromium } from 'playwright';
import { mkdir, writeFile, readFile, unlink, rmdir } from 'node:fs/promises';
import { resolve, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const directory = new URL('../screenshots/', import.meta.url);
await mkdir(directory, { recursive: true });
// Remove only screenshots created by an earlier URL/path conversion mistake.
if (directory.pathname !== fileURLToPath(directory)) {
  for (const file of ['initial.png', '01-capture.png', '02-cards.png', '03-practice.png']) {
    await unlink(resolve(directory.pathname, file)).catch(() => {});
  }
  for (const folder of [directory.pathname, dirname(directory.pathname), dirname(dirname(directory.pathname))]) {
    await rmdir(folder).catch(() => {}); // Only remove an empty directory.
  }
}
const browser = await chromium.launch({ headless: true, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
  const errors = [];
  const logs = [];
  page.on('console', (entry) => logs.push(entry.text()));
  // Use the exact official npm runtime when its CDN is unreachable. No runtime
  // API or application behavior is mocked by this route.
  const runtime = resolve(import.meta.dirname, '../node_modules/@yodaos-pkg/ink');
  await page.route('https://ga.jspm.io/npm:@yodaos-pkg/ink@0.18.0/**', async (route) => {
    const suffix = decodeURIComponent(new URL(route.request().url()).pathname.split('/ink@0.18.0/')[1] || 'index.js');
    const file = resolve(runtime, suffix);
    if (!file.startsWith(runtime + '/')) return route.abort();
    const contentType = extname(file) === '.wasm' ? 'application/wasm' : extname(file) === '.js' ? 'text/javascript' : 'application/octet-stream';
    try { await route.fulfill({ body: await readFile(file), contentType, headers: { 'Access-Control-Allow-Origin': '*' } }); }
    catch { await route.abort(); }
  });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => { if (entry.type() === 'error') errors.push(entry.text()); });
  page.on('requestfailed', (request) => errors.push(`${request.url()}: ${request.failure()?.errorText}`));
  await page.goto(process.argv[2] || 'http://127.0.0.1:8788/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(10000);
  await page.screenshot({ path: fileURLToPath(new URL('initial.png', directory)), fullPage: true });
  console.log('BODY:', (await page.locator('body').innerText()).slice(0, 6000));
  console.log('FRAMES:', page.frames().map((frame) => frame.url()));
  console.log('ERRORS:', errors);
  const canvas = page.locator('#preview-canvas');
  const capture = await canvas.screenshot({ path: fileURLToPath(new URL('01-capture.png', directory)) });
  assert(capture.length > 1000, 'The capture screen must render');
  // Production has one camera action. Full card/practice transport is checked
  // separately by photo-fixture-smoke.mjs with explicitly labeled host fixtures.
  console.log('FINAL STATUS:', await page.locator('#preview-status').innerText());
  console.log('FINAL ERRORS:', errors);
  console.log('LOGS:', logs.slice(-20));
  assert.equal(errors.length, 0, 'The official runtime must not report rendering errors');
  await writeFile(new URL('preview-report.json', directory), JSON.stringify({ runtime: 'official Ink 0.18.0 (local npm package)', errors, status: await page.locator('#preview-status').innerText() }, null, 2));
} finally { await browser.close(); }

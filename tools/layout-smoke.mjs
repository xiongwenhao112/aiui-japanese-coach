import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { layoutCases } from './layout-cases.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = new URL('../screenshots/layout-test/', import.meta.url);
await mkdir(directory, { recursive: true });
let server;
let browser;
const errors = [];
const seen = [];
const logs = [];
try {
  server = spawn(process.execPath, ['tools/photo-fixture-preview.mjs'], { cwd: root,
    env: { ...process.env, AIUI_LAYOUT_FIXTURE: '1', AIUI_PHOTO_PREVIEW_PORT: '8790' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('Preview start timeout')), 10000);
    server.once('error', (error) => { clearTimeout(timeout); reject(error); });
    server.once('exit', (code) => { clearTimeout(timeout); reject(Error('Preview exit ' + code)); });
    server.stdout.on('data', (bytes) => { if (bytes.toString().includes('127.0.0.1:8790')) { clearTimeout(timeout); resolve(); } });
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1500 }, deviceScaleFactor: 2 });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => {
    logs.push(entry.text());
    if (entry.type() === 'error') errors.push(entry.text());
    const match = entry.text().match(/LAYOUT_FIXTURE\s+(\S+)/);
    if (match) seen.push(match[1]);
  });
  await page.goto('http://127.0.0.1:8790/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__PHOTO_TEST_VIEW__?.isRunning());
  await page.waitForTimeout(700);
  const canvas = page.locator('#preview-canvas');
  await canvas.focus();
  for (const size of [{ width: 480, height: 352 }, { width: 640, height: 480 }]) {
    await page.evaluate(({ width, height }) => {
      document.documentElement.style.setProperty('--preview-width', width + 'px');
      document.documentElement.style.setProperty('--preview-height', height + 'px');
      window.__PHOTO_TEST_VIEW__.setViewport(width, height, { scaleFactor: 2, layoutMode: 'bounded', resetScroll: true });
    }, size);
    for (const fixture of layoutCases) {
      await page.keyboard.press('KeyL');
      await page.waitForTimeout(180);
      assert.equal(seen.at(-1), fixture.name);
      const initial = await canvas.screenshot({ path: fileURLToPath(new URL(`${size.width}-${fixture.name}.png`, directory)) });
      if (fixture.name === 'verifying') {
        await page.waitForTimeout(2100);
        const animated = await canvas.screenshot({ path: fileURLToPath(new URL(`${size.width}-loading-motion.png`, directory)) });
        assert(!animated.equals(initial), 'Loading animation must move while the completed-word count stays fixed');
      }
      if (fixture.name === 'extended-word') {
        for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowDown');
        await page.waitForTimeout(180);
        const end = await canvas.screenshot({ path: fileURLToPath(new URL(`${size.width}-extended-word-end.png`, directory)) });
        assert(!end.equals(initial), 'Long card must scroll to the remaining text');
        for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowUp');
        await page.waitForTimeout(180);
        const restored = await canvas.screenshot({ path: fileURLToPath(new URL(`${size.width}-extended-word-restored.png`, directory)) });
        assert(!restored.equals(end), 'Long card must scroll back toward its beginning');
      }
    }
  }
  assert.equal(seen.length, layoutCases.length * 2);
  assert.deepEqual(errors, []);
  await writeFile(new URL('report.json', directory), JSON.stringify({ officialRuntime: 'Ink 0.18.0',
    cases: layoutCases.map(({ name }) => name), viewports: ['480×352', '640×480'], screenshots: seen.length + 6, errors,
    loadingMotion: 'Frames differ at a fixed 4/8 loaded count in both viewports.',
    longCardScroll: 'Down and Up change the displayed content in both viewports; boundaries require screenshot review.',
    scope: 'Injected UI states in the official Ink runtime, including maximum-length fields, pending/retry, permission/network errors, all capture phases and dictionary source. Screenshots require visual review; no live model, actual camera, real pronunciation or physical glasses test.' }, null, 2));
  console.log(`Rendered ${seen.length} official Ink layout states; runtime errors: ${errors.length}.`);
} catch (error) { console.error(logs.slice(-10)); throw error; }
finally { await browser?.close(); server?.kill(); }

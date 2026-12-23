import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const root = fileURLToPath(new URL('../', import.meta.url));
const directory = new URL('../screenshots/performance-test/', import.meta.url);
await mkdir(directory, { recursive: true });
const reports = [];
for (const mode of ['fast', 'mixed']) {
  let server; let browser; let ui = {}; const errors = []; const events = []; const logs = [];
  try {
    server = spawn(process.execPath, ['tools/photo-fixture-preview.mjs'], { cwd: root,
      env: { ...process.env, AIUI_PERFORMANCE_FIXTURE: mode, AIUI_PHOTO_PREVIEW_PORT: '8790', AIUI_SPEECH_FIXTURE: 'host' },
      stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Preview start timeout')), 10000);
      server.once('error', reject);
      server.stdout.on('data', (bytes) => { if (bytes.toString().includes('127.0.0.1:8790')) { clearTimeout(timer); resolve(); } });
    });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1120, height: 1250 }, deviceScaleFactor: 2 });
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (entry) => {
      logs.push(entry.text());
      if (entry.type() === 'error') errors.push(entry.text());
      const match = entry.text().match(/PHOTO_TEST_UI\s+(\{.*\})/);
      if (match) { ui = JSON.parse(match[1]); events.push({ at: Date.now(), ...ui }); }
    });
    await page.goto('http://127.0.0.1:8790/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__PHOTO_TEST_VIEW__?.isRunning());
    const canvas = page.locator('#preview-canvas');
    const wait = async (condition) => {
      const until = Date.now() + 15000;
      while (!condition() && Date.now() < until) await page.waitForTimeout(25);
      assert(condition(), JSON.stringify(ui));
    };
    const started = Date.now();
    await canvas.click({ position: { x: 190, y: 232 } });
    await wait(() => ui.screen === 'cards' && ui.ready > 0);
    const firstReadyMs = Date.now() - started;
    if (mode === 'mixed') {
      await wait(() => ui.ready === 9 && ui.phase !== 'ready');
      await canvas.screenshot({ path: fileURLToPath(new URL('mixed-while-verifying.png', directory)) });
      await canvas.focus();
      await page.keyboard.press('ArrowRight');
      await wait(() => ui.index === 1);
      assert.notEqual(ui.phase, 'ready', 'Navigation must work while verification is pending');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => window.__PHOTO_TEST_SPEECH__?.completed);
      assert.notEqual(ui.phase, 'ready', 'An already verified word must be playable during the delayed request');
    }
    await wait(() => ui.phase === 'ready' && ui.ready === 10);
    const allCardsMs = Date.now() - started;
    if (mode === 'mixed') assert.equal(ui.index, 1);
    await canvas.screenshot({ path: fileURLToPath(new URL(`${mode}-ready.png`, directory)) });
    const evidence = await (await page.request.get('http://127.0.0.1:8790/evidence')).json();
    assert.equal(evidence.imageRequests, 1);
    assert.equal(evidence.selectionRequests, mode === 'fast' ? 0 : 1);
    assert.deepEqual(errors, []);
    reports.push({ ...evidence, scenario: mode, firstUsableCardMs: firstReadyMs, allCardsMs, errors });
  } catch (error) { console.error(logs.slice(-12)); throw error; }
  finally { await browser?.close(); if (server) { server.kill(); await new Promise((resolve) => server.once('exit', resolve)); } }
}
const report = { scope: 'Official Ink 0.18.0, synthetic object detections with real full dictionary; mixed-mode verification is deliberately delayed 1800 ms. Verifies progressive rendering, navigation and simulated host speech during background verification. Not live vision accuracy, Japanese audio quality or physical glasses latency.', reports };
await writeFile(new URL('report.json', directory), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));

// Real deployed dictionary/audio, official Ink; photo/vision are fixtures.
// Cold words can incur server-side TTS/ASR usage. No credentials are read here.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const { version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const output = resolve(root, process.env.AIUI_SMOKE_OUTPUT || `output/experience-${version}`);
await mkdir(output, { recursive: true });
const origin = 'http://127.0.0.1:8796';
let preview, browser;
const frames = [], errors = [], logs = [], requests = [];
let completed = 0;
try {
  preview = spawn(process.execPath, ['tools/photo-fixture-preview.mjs'], { cwd: root,
    env: { ...process.env, AIUI_FIXTURE_PROJECT: process.env.AIUI_FIXTURE_PROJECT || `dist/studio-online-${version}`,
      AIUI_PHOTO_PREVIEW_PORT: '8796', AIUI_SPEECH_FIXTURE: 'server' },
    stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Preview timeout')), 10000);
    preview.once('error', reject);
    preview.stdout.on('data', (bytes) => { if (bytes.toString().includes(origin)) { clearTimeout(timer); resolve(); } });
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1120, height: 1250 }, deviceScaleFactor: 2 });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => { if (request.url() === 'https://os.modverify.cn/v1/speech' && request.method() === 'POST') requests.push(Date.now()); });
  page.on('console', (event) => {
    const text = event.text(); logs.push(text);
    const match = text.match(/PHOTO_TEST_UI\s+(\{.*?\})/);
    if (match) frames.push(JSON.parse(match[1]));
    if (text.includes('PHOTO_TEST_DIRECT_PLAYBACK_COMPLETED')) completed++;
  });
  const wait = async (check, label, timeout = 50000) => {
    const end = Date.now() + timeout;
    while (!check() && Date.now() < end) await page.waitForTimeout(100);
    assert(check(), label);
  };
  await page.goto(origin);
  await page.waitForFunction(() => window.__PHOTO_TEST_VIEW__?.isRunning());
  await page.waitForTimeout(700);
  const canvas = page.locator('#preview-canvas');
  await canvas.screenshot({ path: resolve(output, '01-home.png') });
  await canvas.click({ position: { x: 190, y: 232 } });
  await wait(() => frames.at(-1)?.screen === 'cards', 'The prepared scene must open');
  assert.equal(frames.at(-1).total, 5);
  assert.equal(frames.at(-1).ready, 5, 'Every smoke-check word must have usable audio');
  assert.equal(completed, 0, 'Preloading must not speak');
  await canvas.screenshot({ path: resolve(output, '02-ready.png') });
  await canvas.focus();
  for (let i = 0; i < 3; i++) { await page.keyboard.press('ArrowDown'); await page.waitForTimeout(250); }
  assert.equal(frames.at(-1).index, 3);
  const before = requests.length;
  await canvas.click({ position: { x: 240, y: 160 } });
  await wait(() => completed === 1, 'Phone must play its preloaded audio');
  await canvas.click({ position: { x: 240, y: 160 } });
  await wait(() => completed === 2, 'Replay must complete');
  assert.equal(requests.length, before, 'No synthesis/download when playing a ready word');
  await canvas.screenshot({ path: resolve(output, '03-phone.png') });
  await canvas.focus(); await page.keyboard.press('ArrowDown'); await page.waitForTimeout(250);
  await canvas.screenshot({ path: resolve(output, '04-next-card.png') });
  await page.keyboard.press('Backspace'); await page.keyboard.press('ArrowUp'); await page.keyboard.press('Enter');
  await wait(() => frames.at(-1)?.screen === 'sources', 'Source gesture remains available');
  await canvas.screenshot({ path: resolve(output, '05-sources.png') });
  await page.keyboard.press('Enter');
  await wait(() => frames.at(-1)?.screen === 'capture', 'Can return to home');
  assert.deepEqual(errors, []);
  await writeFile(resolve(output, 'report.json'), JSON.stringify({
    scope: 'Official Ink 0.18.0 with fixture photo/vision and REAL HTTPS dictionary/verified audio. Browser playback completion is verified; physical glasses, camera/model accuracy and human pronunciation quality are unverified.',
    frames, gatewayRequests: requests.length, completed, errors,
  }, null, 2));
  console.log(JSON.stringify({ ready: 5, gatewayRequests: requests.length, completed, errors }));
} finally {
  await writeFile(resolve(output, 'runtime.log'), logs.join('\n'));
  await browser?.close(); preview?.kill();
}

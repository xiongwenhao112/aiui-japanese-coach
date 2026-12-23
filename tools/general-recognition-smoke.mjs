import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = new URL('../screenshots/ten-card-test/', import.meta.url);
await mkdir(directory, { recursive: true });
const origin = 'http://127.0.0.1:8790';
let preview;
let browser;
const errors = [];
const indices = [];
const states = [];
const logs = [];
const timer = setTimeout(() => { console.error('Ten-card preview timed out'); process.exit(1); }, 60000);
timer.unref();
try {
  preview = spawn(process.execPath, ['tools/photo-fixture-preview.mjs'], { cwd: root,
    env: { ...process.env, AIUI_PHOTO_PREVIEW_PORT: '8790', AIUI_TEN_WORD_FIXTURE: '1', AIUI_SPEECH_FIXTURE: 'host' },
    stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('Preview failed to start')), 10000);
    preview.on('error', (error) => { clearTimeout(timeout); reject(error); });
    preview.on('exit', (code) => { clearTimeout(timeout); reject(Error(`Preview exited ${code}`)); });
    preview.stdout.on('data', (chunk) => { if (chunk.toString().includes(origin)) { clearTimeout(timeout); resolve(); } });
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1120, height: 1250 }, deviceScaleFactor: 2 });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => {
    logs.push(entry.text());
    if (entry.type() === 'error') errors.push(entry.text());
    const index = entry.text().match(/PHOTO_TEST_CARD_INDEX\s+(\d+)/);
    if (index) indices.push(Number(index[1]));
    const state = entry.text().match(/PHOTO_TEST_CARD_STATE\s+(\{.*?\})/);
    if (state) states.push(JSON.parse(state[1]));
  });
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__PHOTO_TEST_VIEW__?.isRunning());
  await page.waitForTimeout(800);
  const canvas = page.locator('#preview-canvas');
  const shot = (name) => canvas.screenshot({ path: fileURLToPath(new URL(name, directory)) });
  await shot('01-capture.png');
  await canvas.click({ position: { x: 190, y: 232 } });
  const until = Date.now() + 15000;
  while (!states.length && Date.now() < until) await page.waitForTimeout(100);
  assert.equal(indices.at(-1), 0);
  await shot('02-first.png');
  await canvas.focus();
  for (let index = 1; index < 10; index++) {
    await page.waitForTimeout(250);
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(60);
    assert.equal(indices.at(-1), index);
    if (index === 5) await shot('03-repaired-fridge.png');
  }
  assert.deepEqual(indices, Array.from({ length: 10 }, (_, i) => i));
  assert(states.every((state) => state.dictionaryStatus === 'matched'));
  assert(states.some((state) => state.japanese === '冷蔵庫' && state.reading === 'れいぞうこ'));
  await shot('04-tenth.png');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__PHOTO_TEST_SPEECH__?.completed);
  const speech = await page.evaluate(() => window.__PHOTO_TEST_SPEECH__);
  assert.match(speech.text, /きーぼーど/);
  await shot('05-listened-tenth.png');
  const lastPosition = indices.length;
  for (let index = 8; index >= 0; index--) {
    await page.waitForTimeout(250);
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(60);
    assert.equal(indices.at(-1), index);
  }
  assert.deepEqual(indices.slice(lastPosition), [8, 7, 6, 5, 4, 3, 2, 1, 0]);
  await canvas.focus();
  await page.keyboard.press('Backspace');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  await shot('06-sources.png');
  await canvas.focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  await shot('07-return-to-camera.png');
  const evidence = await (await page.request.get(origin + '/evidence')).json();
  assert.equal(evidence.imageRequests, 1);
  assert.equal(evidence.returnedObjects, 10);
  assert.equal(evidence.imageBytesVerified, true);
  assert.equal(evidence.selectionRequests, 2);
  assert.deepEqual(evidence.selectionObjectCounts, [5, 1]);
  assert.deepEqual(errors, []);
  const report = { ...evidence, indices, states, speech, errors, officialRuntime: 'Ink 0.18.0',
    scope: 'Synthetic ten-object detections, actual complete dictionary, mocked sense selection and host speech. Tests automatic rename/retrieval repair with the original photo, all ten cards, sequential navigation, sources and return. No live vision accuracy, real Japanese audio or physical-glasses validation.' };
  await writeFile(new URL('report.json', directory), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  await browser?.contexts()[0]?.pages()[0]?.screenshot({ path: fileURLToPath(new URL('failure.png', directory)), fullPage: true });
  console.error(logs.slice(-12));
  throw error;
} finally { await browser?.close(); preview?.kill(); clearTimeout(timer); }

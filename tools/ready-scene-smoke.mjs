// Official Ink integration with a real online dictionary and explicitly mocked
// camera/vision/TTS/ASR. No real credentials or paid speech calls are used.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { pcmWav } from '../tests/wav-fixture.mjs';

const root = resolve(import.meta.dirname, '..');
const wordFailure = process.argv.includes('--word-failure');
const tenWords = process.argv.includes('--ten-words');
const totalCards = tenWords ? 10 : 5;
const output = resolve(root, 'screenshots', tenWords ? 'ready-ten-cards' : wordFailure ? 'ready-word-retry' : 'ready-audio-retry');
await mkdir(output, { recursive: true });
const origin = 'http://127.0.0.1:8790';
const ui = [], states = [], requests = [], errors = [], logs = [];
const clips = new Map();
let preview, browser, completed = 0, rejectPhone = !wordFailure;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  preview = spawn(process.execPath, ['tools/photo-fixture-preview.mjs'], { cwd: root,
    env: { ...process.env, AIUI_FIXTURE_PROJECT: process.env.AIUI_FIXTURE_PROJECT || 'dist/studio-online-0.6.0',
      AIUI_PHOTO_PREVIEW_PORT: '8790', AIUI_SPEECH_FIXTURE: 'direct',
      AIUI_TEN_WORD_FIXTURE: tenWords ? '1' : '0',
      AIUI_AI_WORD_FIXTURE: wordFailure ? '1' : '0', AIUI_RETRY_FIXTURE: wordFailure ? '1' : '0' },
    stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Preview startup timeout')), 10000);
    preview.once('error', reject);
    preview.stdout.on('data', (data) => { if (data.toString().includes(origin)) { clearTimeout(timer); resolve(); } });
    preview.once('exit', (code) => { clearTimeout(timer); reject(Error('Preview exited: ' + code)); });
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1120, height: 1250 }, deviceScaleFactor: 2 });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (event) => {
    const text = event.text(); logs.push(text);
    if (event.type() === 'error' && !/status of 503/.test(text)) errors.push(text);
    const state = text.match(/PHOTO_TEST_UI\s+(\{.*?\})/);
    if (state) ui.push(JSON.parse(state[1]));
    const card = text.match(/PHOTO_TEST_CARD_STATE\s+(\{.*?\})/);
    if (card) states.push(JSON.parse(card[1]));
    if (text.includes('PHOTO_TEST_DIRECT_PLAYBACK_COMPLETED')) completed++;
  });
  await page.route('https://dashscope.aliyuncs.com/**', async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: {
      'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS',
    } });
    assert.equal(route.request().headers().authorization, 'Bearer offline-fixture-key');
    const body = route.request().postDataJSON();
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (body.model === 'qwen3-asr-flash') return route.fulfill({ status: 200, headers, contentType: 'application/json',
      body: JSON.stringify({ choices: [{ finish_reason: 'stop', message: {
        content: clips.get(body.messages[0].content[0].input_audio.data),
      } }] }) });
    assert.equal(body.input.language_type, 'Japanese');
    requests.push({ text: body.input.text, language: body.input.language_type });
    await delay(700);
    if (rejectPhone && /フォン|ふぉん/.test(body.input.text)) {
      rejectPhone = false;
      return route.fulfill({ status: 503, headers, contentType: 'application/json', body: '{}' });
    }
    const url = `https://test.oss-cn-beijing.aliyuncs.com/ready-${requests.length}.wav`;
    clips.set(url, body.input.text);
    return route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify({ output: { audio: { url } } }) });
  });
  await page.route('https://test.oss-cn-beijing.aliyuncs.com/**', (route) => route.fulfill({
    status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'audio/wav',
    body: pcmWav(Array.from({ length: 2400 }, (_, i) => Math.round(Math.sin(i * Math.PI / 12) * 1200))),
  }));
  const wait = async (predicate, label, milliseconds = 20000) => {
    const until = Date.now() + milliseconds;
    while (!predicate() && Date.now() < until) await page.waitForTimeout(60);
    assert(predicate(), label);
  };
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__PHOTO_TEST_VIEW__?.isRunning());
  await page.waitForTimeout(800);
  const canvas = page.locator('#preview-canvas');
  const shot = (name) => canvas.screenshot({ path: resolve(output, name + '.png') });
  await shot('01-capture');
  await canvas.click({ position: { x: 190, y: 232 } });
  await wait(() => ui.some((s) => s.screen === 'capture' && s.total === totalCards && s.ready > 0), 'Loading count must come from prepared words');
  await page.waitForTimeout(350);
  await shot('02-loading');
  await wait(() => ui.at(-1)?.screen === 'cards', 'Scene must enter with the failed card retained');
  const first = ui.findIndex((s) => s.screen === 'cards');
  assert(ui.slice(0, first).every((s) => s.screen === 'capture'));
  assert.equal(ui[first].ready, totalCards - 1);
  assert.equal(ui[first].total, totalCards);
  assert.equal(completed, 0, 'Preloading must not play audio');
  const preparedCalls = requests.length;
  await shot('03-ready-card');
  await canvas.click({ position: { x: 240, y: 160 } });
  await wait(() => completed === 1, 'Ready card must play');
  assert.equal(requests.length, preparedCalls, 'Playing a ready card must not synthesize');
  await canvas.focus();
  for (let i = 0; i < 3; i++) { await page.keyboard.press('ArrowDown'); await page.waitForTimeout(250); }
  assert.equal(ui.at(-1).index, 3);
  assert.equal(states.at(-1).loadState, 'failed');
  await shot('04-failed-card');
  const beforeRetry = await (await page.request.get(origin + '/evidence')).json();
  await canvas.click({ position: { x: 240, y: 160 } });
  await page.waitForTimeout(150);
  await shot('05-retrying-card');
  await wait(() => completed === 2, 'Successful single-card retry must automatically play');
  assert.equal(ui.at(-1).ready, totalCards);
  assert.equal(ui.at(-1).index, 3);
  assert.equal(states.at(-1).loadState, 'ready');
  assert.equal(requests.length, preparedCalls + 1);
  if (tenWords) {
    await canvas.focus();
    for (let index = 4; index < 10; index++) {
      await page.keyboard.press('ArrowDown'); await page.waitForTimeout(250);
      assert.equal(ui.at(-1).index, index);
      assert.equal(states.at(-1).loadState, 'ready');
    }
    await shot('08-tenth-ready');
  }
  const afterRetry = await (await page.request.get(origin + '/evidence')).json();
  assert.equal(afterRetry.imageRequests, 1);
  assert.equal(afterRetry.imageBytesVerified, true);
  if (wordFailure) {
    assert(afterRetry.selectionRequests > beforeRetry.selectionRequests);
    assert(afterRetry.selectionObjectCounts.slice(beforeRetry.selectionObjectCounts.length).every((n) => n === 1));
  } else assert.equal(afterRetry.selectionRequests, beforeRetry.selectionRequests, 'Audio retry must not recheck words');
  await shot('06-retry-ready');
  await canvas.click({ position: { x: 240, y: 160 } });
  await wait(() => completed === 3, 'Replay must complete');
  assert.equal(requests.length, preparedCalls + 1);
  await canvas.focus();
  await page.keyboard.press('Backspace');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await wait(() => ui.at(-1)?.screen === 'sources', 'Source gesture must still work');
  await shot('07-sources');
  await page.keyboard.press('Enter');
  await wait(() => ui.at(-1)?.screen === 'capture' && ui.at(-1)?.phase === 'ready', 'Return to capture');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Backspace');
  await page.waitForTimeout(800);
  assert.equal(ui.at(-1).screen, 'capture');
  assert.equal(ui.at(-1).phase, 'ready');
  assert.deepEqual(errors, []);
  const report = { officialRuntime: 'Ink 0.18.0', wordFailure, tenWords, ui, states, requests, completed, evidence: afterRetry, errors,
    scope: 'Real online dictionary. Synthetic camera/vision/TTS/ASR and test tones; no paid speech, physical glasses or pronunciation-quality validation.' };
  await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ wordFailure, requests: requests.length, completed, firstReady: ui[first].ready, errors }));
} catch (error) {
  await writeFile(resolve(output, 'failure.log'), logs.join('\n'));
  await browser?.contexts()[0]?.pages()[0]?.screenshot({ path: resolve(output, 'failure.png'), fullPage: true });
  throw error;
} finally { await browser?.close(); preview?.kill(); }

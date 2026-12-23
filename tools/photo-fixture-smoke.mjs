import { chromium } from 'playwright';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { pcmWav } from '../tests/wav-fixture.mjs';

const serve = process.argv.includes('--serve');
const directSpeech = process.argv.includes('--direct-speech');
const speechValidation = process.argv.includes('--speech-validation');
const newWord = process.argv.includes('--new-word');
const retryWord = process.argv.includes('--retry-word');
const aiWord = process.argv.includes('--ai-word') || retryWord;
const fixtureProject = resolve(import.meta.dirname, '..', process.env.AIUI_FIXTURE_PROJECT || 'dist/studio-project');
const dictionaryManifest = JSON.parse(await readFile(resolve(fixtureProject, 'assets/dictionary/manifest.json'), 'utf8'));
const partialDictionary = dictionaryManifest.partial === true;
const remoteDictionary = dictionaryManifest.remote === true;
const origin = serve ? 'http://127.0.0.1:8790' : process.argv[2] || 'http://127.0.0.1:8789';
const directory = new URL(retryWord ? '../screenshots/retry-test/' : process.env.AIUI_FIXTURE_PROJECT ? '../screenshots/download-check-test/' : aiWord ? '../screenshots/ai-supplement-test/' : newWord ? '../screenshots/dictionary-test/' : '../screenshots/photo-test/', import.meta.url);
await mkdir(directory, { recursive: true });
let browser;
let preview;
const errors = [];
const logs = [];
const cardIndices = [];
const cardStates = [];
const directRequests = [];
const verificationRequests = [];
const fixtureClips = new Map();
let phoneRejected = false;
const dictionaryBatches = [];
let directThrottled = false;
let directCompleted = false;
let directPlaybackCount = 0;
const timer = setTimeout(() => { console.error('Photo fixture preview timed out'); process.exit(1); }, 120000);
timer.unref();
try {
  if (serve) {
    preview = spawn(process.execPath, [fileURLToPath(new URL('photo-fixture-preview.mjs', import.meta.url))], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      env: { ...process.env, AIUI_PHOTO_PREVIEW_PORT: '8790', AIUI_RETRY_FIXTURE: retryWord ? '1' : '0', AIUI_NEW_WORD_FIXTURE: newWord ? '1' : '0', AIUI_AI_WORD_FIXTURE: aiWord ? '1' : '0', AIUI_SPEECH_FIXTURE: directSpeech ? 'direct' : 'host' }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Fixture server did not start')), 10000);
      preview.on('error', reject);
      preview.on('exit', (code) => { clearTimeout(timeout); reject(new Error(`Fixture server exited: ${code}`)); });
      preview.stdout.on('data', (chunk) => {
        if (chunk.toString().includes(origin)) { clearTimeout(timeout); resolve(); }
      });
    });
  }
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1120, height: 1250 }, deviceScaleFactor: 2 });
  if (directSpeech) {
    await page.route('https://dashscope.aliyuncs.com/**', async (route) => {
      const request = route.request();
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: {
        'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS',
      } });
      assert.equal(request.headers().authorization, 'Bearer offline-fixture-key');
      const body = request.postDataJSON();
      if (body.model === 'qwen3-asr-flash') {
        const clip = fixtureClips.get(body.messages[0].content[0].input_audio.data);
        assert(clip, 'Verification must reference a synthesized clip');
        let transcript = clip.text;
        if (speechValidation && !phoneRejected && clip.text === 'スマートフォン。') {
          phoneRejected = true;
          transcript = 'スマートフォンを使っています。';
        }
        verificationRequests.push({ transcript });
        return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
          body: JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: transcript } }] }) });
      }
      if (!directThrottled) {
        directThrottled = true;
        return route.fulfill({ status: 429, contentType: 'application/json', headers: {
          'Access-Control-Allow-Origin': '*', 'Retry-After': '0',
        }, body: JSON.stringify({ code: 'Throttling.RateQuota' }) });
      }
      directRequests.push({ text: body.input.text, language: body.input.language_type });
      const audioUrl = `https://test.oss-cn-beijing.aliyuncs.com/${directRequests.length}.wav`;
      fixtureClips.set(audioUrl, directRequests.at(-1));
      await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ output: { audio: { url: audioUrl } } }) });
    });
    await page.route('https://test.oss-cn-beijing.aliyuncs.com/**', async (route) => {
      assert.equal(route.request().headers().authorization, undefined);
      const wav = pcmWav(Array.from({ length: 2400 }, (_, index) => Math.round(Math.sin(index * 2 * Math.PI * 440 / 24000) * 1200)));
      wav.writeUInt32LE(0x7fffffbf, 4); wav.writeUInt32LE(0x7fffff9b, 40);
      await route.fulfill({ status: 200, contentType: 'audio/wav', headers: { 'Access-Control-Allow-Origin': '*' }, body: wav });
    });
  }
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => {
    if (entry.type() === 'error' && !(directSpeech && /status of 429/.test(entry.text()))) errors.push(entry.text());
    logs.push(entry.text());
    const dictionaryBatch = entry.text().match(/\[AIUI dictionary\]\s+(\{.*?\})/);
    if (dictionaryBatch) dictionaryBatches.push(JSON.parse(dictionaryBatch[1]));
    if (entry.text().includes('PHOTO_TEST_DIRECT_PLAYBACK_COMPLETED')) { directCompleted = true; directPlaybackCount++; }
    const cardIndex = entry.text().match(/PHOTO_TEST_CARD_INDEX\s+(\d+)/);
    if (cardIndex) cardIndices.push(Number(cardIndex[1]));
    const cardState = entry.text().match(/PHOTO_TEST_CARD_STATE\s+(\{.*?\})/);
    if (cardState) cardStates.push(JSON.parse(cardState[1]));
    if (/DEVICE_SPEECH_API|\[AIUI speech\]|\[AIUI dictionary|PHOTO_TEST_FAILURE/.test(entry.text())) console.log(entry.text());
  });
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  console.log('Loaded photo fixture preview');
  await page.waitForFunction(() => window.__PHOTO_TEST_VIEW__?.isRunning());
  await page.waitForTimeout(1000);
  const baseline = (await (await page.request.get(origin + '/evidence')).json()).imageRequests;
  const canvas = page.locator('#preview-canvas');
  const shot = (name) => canvas.screenshot({ path: fileURLToPath(new URL(name, directory)) });
  await shot('01-capture.png');
  console.log('Opening imported photo');
  await canvas.click({ position: { x: 190, y: 232 } });
  await page.waitForFunction(async (previousRequests) => {
    const response = await fetch('/evidence');
    const result = await response.json();
    return result.imageRequests > previousRequests && result.imageBytesVerified;
  }, baseline, { timeout: 15000 });
  console.log('Verified photo bytes in model request');
  const cardsDeadline = Date.now() + Number(process.env.AIUI_CARDS_WAIT_MS || 15000);
  while (!cardIndices.length && Date.now() < cardsDeadline) await page.waitForTimeout(100);
  await canvas.focus();
  assert.equal(cardIndices.at(-1), 0);
  // Replay a noisy temple-slide burst through the real Ink keyboard path,
  // including a follow-up button report from the same direction.
  for (let index = 0; index < 5; index++) {
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(75);
  }
  await canvas.click({ position: { x: 425, y: 160 } });
  await page.waitForTimeout(50);
  assert.deepEqual(cardIndices, [0, 1], 'One noisy slide must stop on card 2');
  for (let index = 0; index < 3; index++) {
    await page.waitForTimeout(250);
    await page.keyboard.press('ArrowDown');
  }
  await page.waitForTimeout(50);
  assert.deepEqual(cardIndices, [0, 1, 2, 3, 4], 'Separate slides must visit every card');
  for (let index = 0; index < 4; index++) {
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(250);
  }
  assert.deepEqual(cardIndices, [0, 1, 2, 3, 4, 3, 2, 1, 0]);
  const sliderIndices = cardIndices.slice();
  console.log('Verified slider sequence:', sliderIndices.join(' → '));
  const hashes = [];
  for (const [index, name] of ['book', 'mug', 'apple', 'phone', 'keys'].entries()) {
    const bytes = await shot(`${String(index + 2).padStart(2, '0')}-${name}.png`);
    hashes.push(createHash('sha256').update(bytes).digest('hex'));
    if (index < 4) {
      await canvas.click({ position: { x: 425, y: 160 } });
      await page.waitForTimeout(200);
    }
  }
  assert.equal(new Set(hashes).size, 5, 'All five cards must render differently');
  if (aiWord) {
    await canvas.click({ position: { x: 50, y: 160 } });
    await page.waitForTimeout(250);
    if (retryWord) {
      assert(cardStates.some((card) => card.dictionaryStatus === 'unmatched' && card.reading === '待核对'));
      await shot('12-pending-retry.png');
      await canvas.click({ position: { x: 240, y: 160 } });
      const retryDeadline = Date.now() + 15000;
      while (!cardStates.some((card) => card.dictionaryStatus === 'ai') && Date.now() < retryDeadline) await page.waitForTimeout(100);
      assert(cardStates.some((card) => card.dictionaryStatus === 'ai' && card.reading === 'こーひー'));
      await shot('13-after-retry.png');
    }
    await canvas.click({ position: { x: 240, y: 160 } });
    if (directSpeech) {
      const deadline = Date.now() + 15000;
      while (directPlaybackCount < 1 && Date.now() < deadline) await page.waitForTimeout(100);
      assert.equal(directPlaybackCount, 1, 'AI completion must be playable');
    } else await page.waitForFunction(() => window.__PHOTO_TEST_SPEECH__?.completed);
    await shot('11-ai-word-listened.png');
  }
  // Return from keys (or the AI coffee card) to apple, then play on the same screen.
  for (let index = 0; index < (aiWord ? 1 : 2); index += 1) {
    await canvas.click({ position: { x: 50, y: 160 } });
    await page.waitForTimeout(200);
  }
  await canvas.click({ position: { x: 240, y: 160 } });
  if (directSpeech) {
    const deadline = Date.now() + 15000;
    while (directPlaybackCount < (aiWord ? 2 : 1) && Date.now() < deadline) await page.waitForTimeout(100);
    assert.equal(directPlaybackCount, aiWord ? 2 : 1, 'Direct WAV playback did not complete');
  } else await page.waitForFunction(() => window.__PHOTO_TEST_SPEECH__?.completed, null, { timeout: 10000 });
  await page.waitForTimeout(1200);
  await shot('07-listening.png');
  await page.screenshot({ path: fileURLToPath(new URL('photo-and-listening.png', directory)), fullPage: true });
  const evidence = await (await page.request.get(origin + '/evidence')).json();
  assert.equal(evidence.imageBytesVerified, true);
  assert.equal(evidence.imageRequests - baseline, 1);
  assert.equal(evidence.returnedObjects, 5);
  assert.equal(evidence.realVisionModel, false);
  if (newWord) {
    assert.equal(evidence.selectionRequests, 1);
    assert(cardStates.some((card) => card.japanese === 'コーヒー' && card.reading === 'こーひー' && card.dictionaryStatus === 'matched'));
  }
  if (aiWord) {
    // Coffee is in the full dictionary, so an AI supplement gets one more
    // sense-selection request there. The diagnostic sample does not contain it.
    assert.equal(evidence.selectionRequests, (retryWord ? 1 : 0) + (partialDictionary ? 1 : 2));
    assert(cardStates.some((card) => card.japanese === 'コーヒー' && card.reading === 'こーひー' && card.dictionaryStatus === 'ai'));
  }
  assert.equal(errors.length, 0, errors.join('\n'));
  const nativeSpeech = await page.evaluate(() => window.__PHOTO_TEST_SPEECH__);
  if (directSpeech) {
    // The whole book lesson uses packaged segments, including Chinese labels
    // and its hint. It must not add a network request.
    for (let index = 0; index < 2; index++) {
      await canvas.click({ position: { x: 50, y: 160 } });
      await page.waitForTimeout(250);
    }
    assert.equal(cardIndices.at(-1), 0);
    await canvas.click({ position: { x: 240, y: 160 } });
    const deadline = Date.now() + 15000;
    while (directPlaybackCount < (aiWord ? 3 : 2) && Date.now() < deadline) await page.waitForTimeout(100);
    assert.equal(directPlaybackCount, aiWord ? 3 : 2, 'Bundled book pronunciation must complete playback');
    await shot('08-bundled-book.png');
    assert.equal(nativeSpeech, undefined, 'Direct mode must not use host TTS');
    assert(logs.some((line) => line.includes('[AIUI speech] direct network: wx.request')),
      'Official Ink must exercise the native wx.request adapter');
    const expectedRequests = [
      { text: 'りんご。', language: 'Japanese' },
      { text: '林果', language: 'Chinese' },
    ];
    if (aiWord) expectedRequests.push({ text: 'こーひー。', language: 'Japanese' });
    assert.deepEqual(directRequests.map((value) => JSON.stringify(value)).sort(),
      expectedRequests.map((value) => JSON.stringify(value)).sort());
    assert.equal(directThrottled, true);
    if (speechValidation) {
      assert.equal(aiWord, false, 'Phone validation uses the original five object fixture');
      for (let i = 0; i < 3; i++) {
        await canvas.click({ position: { x: 425, y: 160 } });
        await page.waitForTimeout(250);
      }
      assert.equal(cardIndices.at(-1), 3);
      const before = directPlaybackCount;
      await canvas.click({ position: { x: 240, y: 160 } });
      const deadline = Date.now() + 15000;
      while (directPlaybackCount < before + 1 && Date.now() < deadline) await page.waitForTimeout(100);
      assert.equal(directPlaybackCount, before + 1);
      assert.equal(phoneRejected, true);
      assert(logs.some((line) => line.includes('JAPANESE_CONTENT_MISMATCH')));
      assert.deepEqual(directRequests.filter(({ language, text }) => language === 'Japanese' && /フォン|ふぉん/.test(text))
        .map(({ text }) => text), ['スマートフォン。', 'すまーとふぉん。']);
      const count = directRequests.length, verifications = verificationRequests.length;
      await canvas.click({ position: { x: 240, y: 160 } });
      const replayDeadline = Date.now() + 15000;
      while (directPlaybackCount < before + 2 && Date.now() < replayDeadline) await page.waitForTimeout(100);
      assert.equal(directPlaybackCount, before + 2);
      assert.equal(directRequests.length, count);
      assert.equal(verificationRequests.length, verifications);
      await shot('14-phone-verified.png');
    }
  } else {
    assert.equal(nativeSpeech.text, '平假名：りんご。罗马音：ringo。近似中文读音：林果。');
    assert.equal(nativeSpeech.path, 'speak');
    assert.equal(nativeSpeech.mode, 'immediate');
  }
  await canvas.focus();
  await page.keyboard.press('Backspace');
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(200);
  await shot('15-source-selected.png');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  assert.match(logs.filter((line) => line.includes('PHOTO_TEST_UI')).at(-1), /"screen":"sources"/);
  await shot('09-dictionary-sources.png');
  await canvas.focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  assert.match(logs.filter((line) => line.includes('PHOTO_TEST_UI')).at(-1), /"screen":"capture"/);
  await shot('10-return-from-sources.png');
  assert.equal(errors.length, 0, errors.join('\n'));
  const report = { ...evidence, fixtureProject, partialDictionary, remoteDictionary, dictionaryBatches, officialRuntime: 'Ink 0.18.0', cardScreenshots: 5, sliderIndices, cardStates,
    nativeSpeech, directRequests, verificationRequests, phoneRejected, directCompleted, directPlaybackCount, directThrottled,
    directTransport: directSpeech ? 'wx.request' : undefined, errors,
    dictionaryScope: remoteDictionary ? 'Real configured HTTPS dictionary service, no mocked dictionary results.' : 'Real bundled dictionary.',
    scope: directSpeech ? 'Official Ink direct-provider request, language segmentation, WAV parsing/joining, playback completion and UI. Vision and speech upstream calls use fixtures/test tones; the book uses its packaged speech assets. No physical glasses or human pronunciation review.' :
      'Offline fixture transport, direct host speech request and UI only. The host plays a test tone; the Page receives no playback-completion signal. No real vision model, physical camera or Japanese audio verification.' };
  await writeFile(new URL('report.json', directory), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  await writeFile(new URL('runtime-failure.log', directory), logs.filter((line) => /PHOTO_TEST|\[AIUI|ERROR|WARN|open_bundle/.test(line)).join('\n'));
  await browser?.contexts()[0]?.pages()[0]?.screenshot({ path: fileURLToPath(new URL('failure.png', directory)), fullPage: true });
  console.error('Preview errors:', errors);
  console.error('Runtime log tail:', logs.slice(-8));
  throw error;
} finally { await browser?.close(); preview?.kill(); clearTimeout(timer); }

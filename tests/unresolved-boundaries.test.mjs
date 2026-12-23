import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServices, Cancelled } from '../modules/services.js';
import { createPage } from '../modules/page.js';

// Offline boundary fixtures only: real page/services/preparation code, fake
// camera bridge and LanguageModel. No image-recognition or hardware claim.
const flush = () => new Promise(resolve => setImmediate(resolve));
const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64'));
const photo = () => ({ data: png.slice().buffer, mimeType: 'image/png' });

function harness(t, { takePhoto = async () => photo(), availability = async () => 'available', create, prompt = async () => '{"objects":[]}' } = {}) {
  const calls = { capture: 0, create: 0, prompt: 0, destroy: 0, lookup: 0, network: 0 };
  const metrics = [], logs = [];
  for (const level of ['info', 'warn']) t.mock.method(console, level, (...args) => logs.push(args));
  t.mock.method(globalThis, 'fetch', async () => { calls.network++; throw new Error('External network is forbidden in this offline test'); });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'LanguageModel');
  globalThis.LanguageModel = { availability, create: async options => {
    calls.create++;
    if (create) return create(options);
    return { prompt: input => { calls.prompt++; return prompt(input); }, destroy() { calls.destroy++; } };
  } };
  t.after(() => { if (original) Object.defineProperty(globalThis, 'LanguageModel', original); else delete globalThis.LanguageModel; });
  const device = { media: { createCameraContext: () => ({ takePhoto(options) { calls.capture++; return takePhoto(options); } }) },
    arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64') };
  const service = createServices({ photoMaxBytes: 1024, modelTimeoutMs: 1000, verificationTimeoutMs: 1000,
    sceneTimeoutMs: 75000, preparationTimeoutMs: 45000, visionStageTimeoutMs: 45000,
    lexiconEndpoint: 'https://example.test/v1/resolve',
    dictionary: { info: { edition: 'offline-test' }, lookup: async () => { calls.lookup++; return []; }, stats: () => ({}), cancel() {}, clear() {} },
    onExperienceMetric: event => metrics.push(event),
  }, device);
  const page = createPage(service, device);
  page.setData = patch => Object.assign(page.data, patch);
  page.onLoad();
  t.after(() => page.onUnload());
  return { service, page, calls, metrics, logs };
}

test('real service handles synchronous camera interaction rejection and asynchronous permission rejection without starting a model', async t => {
  for (const [label, synchronous, detail] of [
    ['synchronous interaction gate', true, 'not interactive'],
    ['asynchronous permission', false, 'permission denied'],
    ['explicit denial is not masked by a timeout-like message', false, '拍照等待较久，请检查相机权限后重试。'],
  ]) await t.test(label, async t => {
    const error = Object.assign(new Error(detail),
      { name: synchronous ? 'InvalidStateError' : 'NotAllowedError' });
    const h = harness(t, { takePhoto: () => { if (synchronous) throw error; return Promise.reject(error); } });
    await h.page.capture();
    assert.equal(h.calls.capture, 1);
    assert.equal(h.calls.create, 0);
    assert.equal(h.calls.network, 0);
    assert.equal(h.page.data.capturePhase, 'camera');
    assert.equal(h.page.data.noticeError, true);
    assert.equal(h.page.data.cards.length, 0);
    assert.equal(h.page._loadingTimer, undefined);
    assert.equal(h.metrics.filter(event => event.event === 'finish').length, 1);
    if (!synchronous) assert.match(h.page.data.notice, /授权/);
  });
});

test('real camera wait stops at 20 seconds without claiming denial and a late photo cannot resume a timed-out capture', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const shutter = Promise.withResolvers();
  let captures = 0;
  const h = harness(t, { takePhoto: () => ++captures === 1 ? shutter.promise : Promise.resolve(photo()) });
  const work = h.page.capture(); await flush();
  t.mock.timers.tick(19999); await flush();
  assert.equal(h.page.data.capturePhase, 'capturing');
  t.mock.timers.tick(1); await work;
  assert.equal(h.page.data.capturePhase, 'camera');
  assert.equal(h.page.data.noticeError, true);
  assert.match(h.page.data.notice, /拍照等待较久/);
  assert.doesNotMatch(h.page.data.notice, /未获授权/);
  assert.equal(h.page._loadingTimer, undefined);
  assert.equal(h.page._captureController, undefined);
  assert.equal(h.calls.create, 0);
  const state = JSON.stringify(h.page.data);
  shutter.resolve(photo()); await flush();
  assert.equal(JSON.stringify(h.page.data), state);
  assert.equal(h.calls.create, 0);
  assert.equal(h.calls.network, 0);
  await h.page.capture();
  assert.equal(h.calls.create, 1, 'an explicit next capture can still open a fresh model session');
  const recovered = JSON.stringify(h.page.data);
  t.mock.timers.tick(75001); await flush();
  assert.equal(JSON.stringify(h.page.data), recovered, 'old shutter and preparation timers cannot alter the completed next capture');
  assert.equal(h.calls.prompt, 1);
});

test('malformed first vision responses stop before dictionary/audio work and release the actual service session', async t => {
  for (const [label, answer, notice] of [
    ['truncated JSON', '{"objects":[', /格式异常/],
    ['wrong top-level shape', '{"objects":{}}', /物体清单/],
    ['null JSON', 'null', /物体清单/],
  ]) await t.test(label, async t => {
    const h = harness(t, { prompt: async () => answer });
    await h.page.capture();
    assert.equal(h.calls.prompt, 1);
    assert.equal(h.calls.lookup, 0);
    assert.equal(h.calls.network, 0);
    assert(h.calls.destroy >= 1);
    assert.equal(h.page.data.cards.length, 0);
    assert.equal(h.page.data.noticeError, true);
    assert.match(h.page.data.notice, notice);
    assert.equal(h.metrics.filter(event => event.event === 'finish').at(-1).outcome, 'error');
    assert.equal(h.page._loadingTimer, undefined);
  });
});

test('a legitimate empty scene remains an empty result rather than a malformed-model error', async t => {
  const h = harness(t);
  await h.page.capture();
  assert.equal(h.calls.prompt, 1);
  assert.equal(h.calls.lookup, 0);
  assert.equal(h.calls.network, 0);
  assert.equal(h.page.data.cards.length, 0);
  assert.equal(h.page.data.noticeError, false);
  assert.match(h.page.data.notice, /暂未找到适合学习/);
  assert.equal(h.metrics.filter(event => event.event === 'finish').at(-1).outcome, 'empty');
});

test('an unavailable host model never creates a session or sends an image prompt', async t => {
  const h = harness(t, { availability: async () => 'unavailable' });
  await h.page.capture();
  assert.equal(h.calls.create, 0);
  assert.equal(h.calls.prompt, 0);
  assert.equal(h.calls.network, 0);
  assert.match(h.page.data.notice, /图片学习服务暂不可用/);
  assert.equal(h.page.data.noticeError, true);
});

test('a model created after its connection timeout is destroyed without touching the newer active session', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const oldCreation = Promise.withResolvers(), currentAnswer = Promise.withResolvers();
  let creations = 0, oldDestroyed = 0, oldPrompts = 0, currentDestroyed = 0, currentPrompts = 0;
  const h = harness(t, { create: async () => ++creations === 1 ? oldCreation.promise : {
    prompt: () => { currentPrompts++; return currentAnswer.promise; }, destroy() { currentDestroyed++; },
  } });
  const stale = h.service.identify(new Blob([png], { type: 'image/png' }));
  const rejected = assert.rejects(stale, /图片学习服务连接超时/);
  await flush(); t.mock.timers.tick(10000); await rejected;
  const current = h.service.identify(new Blob([png], { type: 'image/png' })); await flush();
  assert.equal(currentPrompts, 1);
  oldCreation.resolve({ prompt: async () => { oldPrompts++; return '{"objects":[]}'; }, destroy() { oldDestroyed++; } });
  await flush();
  assert.equal(oldDestroyed, 1);
  assert.equal(oldPrompts, 0);
  assert.equal(currentDestroyed, 0);
  currentAnswer.resolve('{"objects":[]}');
  assert.deepEqual(await current, []);
  assert.equal(currentDestroyed, 1);
  assert.equal(h.calls.network, 0);
});

test('hiding while a model session is opening leaves late creation unusable and a reopened capture independent', async t => {
  const creation = Promise.withResolvers();
  let attempts = 0, oldDestroyed = 0, oldPrompts = 0;
  const h = harness(t, { create: async () => ++attempts === 1 ? creation.promise : {
    prompt: async () => '{"objects":[]}', destroy() {},
  } });
  const work = h.page.capture(); await flush();
  assert.equal(attempts, 1);
  h.page.onHide(); await work;
  assert.equal(h.page.data.cards.length, 0);
  h.page.onShow(); await h.page.capture();
  const state = JSON.stringify(h.page.data);
  creation.resolve({ prompt: async () => { oldPrompts++; return '{"objects":[]}'; }, destroy() { oldDestroyed++; } });
  await flush();
  assert.equal(oldDestroyed, 1);
  assert.equal(oldPrompts, 0);
  assert.equal(JSON.stringify(h.page.data), state);
  assert.equal(h.calls.network, 0);
});

test('cancellation during image encoding prevents the old image prompt without destroying a newer session', async t => {
  const encoded = Promise.withResolvers(), answer = Promise.withResolvers();
  const sessions = [];
  const h = harness(t, { create: async () => {
    const item = { prompts: 0, destroyed: 0, prompt() { this.prompts++; return answer.promise; }, destroy() { this.destroyed++; } };
    sessions.push(item); return item;
  } });
  const stale = h.service.identify({ type: 'image/png', size: png.length, arrayBuffer: () => encoded.promise });
  const rejected = assert.rejects(stale, Cancelled);
  await flush(); h.service.cancelRecognition();
  const current = h.service.identify(new Blob([png], { type: 'image/png' })); await flush();
  encoded.resolve(png.slice().buffer); await rejected;
  assert.equal(sessions[0].prompts, 0);
  assert(sessions[0].destroyed >= 1);
  assert.equal(sessions[1].prompts, 1);
  assert.equal(sessions[1].destroyed, 0);
  answer.resolve('{"objects":[]}'); assert.deepEqual(await current, []);
  assert.equal(h.calls.network, 0);
});

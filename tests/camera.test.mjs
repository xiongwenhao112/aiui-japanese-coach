import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServices, blobDataUrl, Cancelled } from '../modules/services.js';
import { createPage } from '../modules/page.js';
import config from '../config.js';

test('wx camera requests wide capture and native base64 preserves the whole photo', async () => {
  const bytes = new Uint8Array([0, 127, 128, 255]);
  let captureOptions;
  let encoded;
  const deviceApis = {
    media: { createCameraContext: () => ({ takePhoto: async (options) => {
      captureOptions = options; return { data: bytes.buffer, mimeType: 'image/jpeg' };
    } }) },
    arrayBufferToBase64: (buffer) => { encoded = buffer; return Buffer.from(buffer).toString('base64'); },
  };
  const photo = await createServices(config, deviceApis).capture();
  assert.deepEqual(captureOptions, { quality: 'high', mode: 'wide', enableSystemPreview: true });
  assert.equal(photo.type, 'image/jpeg');
  assert.equal(await blobDataUrl(photo, deviceApis), 'data:image/jpeg;base64,AH+A/w==');
  assert.deepEqual(new Uint8Array(encoded), bytes);
});

test('unavailable cameras, empty images and oversized images fail clearly', async () => {
  await assert.rejects(createServices(config, { media: { createCameraContext: () => undefined } }).capture(), /相机暂不可用/);
  const deviceApis = (data) => ({ media: { createCameraContext: () => ({ takePhoto: async () => ({ data }) }) } });
  await assert.rejects(createServices(config, deviceApis(new ArrayBuffer(0))).capture(), /照片为空/);
  await assert.rejects(createServices({ ...config, photoMaxBytes: 1 }, deviceApis(new ArrayBuffer(2))).capture(), /照片数据过大/);
});

for (const size of [5_862_847, 10 * 1024 * 1024]) {
  test(`the application accepts ${size} synthetic photo bytes without altering the whole image`, async (t) => {
    assert.equal(config.photoMaxBytes, 10 * 1024 * 1024);
    // Size-only fixture: no user image or external model is read or called.
    const bytes = new Uint8Array(size);
    bytes[0] = 0xff; bytes[Math.floor(size / 2)] = 0x7f; bytes[size - 1] = 0xd9;
    const services = createServices(config, {
      media: { createCameraContext: () => ({ takePhoto: async () => ({ data: bytes.buffer, mimeType: 'image/jpeg' }) }) },
    });
    t.after(() => services.dispose());
    const photo = await services.capture();
    assert.equal(photo.size, size);
    assert.equal(photo.type, 'image/jpeg');
    assert.equal(Buffer.compare(Buffer.from(await photo.arrayBuffer()), Buffer.from(bytes)), 0);
  });
}

test('one byte above 10 MiB stays on camera and starts no model or network work', async (t) => {
  let models = 0, requests = 0;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'LanguageModel');
  globalThis.LanguageModel = {
    availability: async () => 'available',
    create: async () => { models++; return { prompt: async () => '{"objects":[]}', destroy() {} }; },
  };
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'LanguageModel', original);
    else delete globalThis.LanguageModel;
  });
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('Network forbidden in size boundary test'); });
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args));
  const size = 10 * 1024 * 1024 + 1;
  const device = { media: { createCameraContext: () => ({
    takePhoto: async () => ({ data: new ArrayBuffer(size), mimeType: 'image/jpeg' }),
  }) } };
  const services = createServices(config, device);
  const page = createPage(services, device);
  page.setData = patch => Object.assign(page.data, patch);
  page.onLoad();
  t.after(() => page.onUnload());
  await page.capture();
  assert.equal(page.data.screen, 'capture');
  assert.equal(page.data.capturePhase, 'camera');
  assert.equal(page.data.noticeError, true);
  assert.match(page.data.notice, /照片数据过大/);
  assert.equal(page.data.cards.length, 0);
  assert.equal(models, 0);
  assert.equal(requests, 0);
  const failure = logs.find(args => args[0] === '[AIUI camera]');
  assert.ok(failure);
  assert.equal(JSON.parse(failure[1]).reason, 'too-large');
  assert.equal(JSON.parse(failure[1]).photoBytes, size);
});

test('a photo arriving after cancellation cannot enter recognition', async () => {
  let deliver;
  const deviceApis = { media: { createCameraContext: () => ({ takePhoto: () => new Promise((resolve) => { deliver = resolve; }) }) } };
  const services = createServices(config, deviceApis);
  const pending = services.capture();
  const rejection = assert.rejects(pending, Cancelled);
  services.cancel();
  deliver({ data: new ArrayBuffer(1), mimeType: 'image/jpeg' });
  await rejection;
});

test('camera failures distinguish host rejection from photo validation without leaking host details', async (t) => {
  const privateDetail = 'private-photo https://example.test/image?signature=private-token';
  for (const [name, error, reason] of [
    ['permission', Object.assign(new Error(privateDetail), { name: 'NotAllowedError' }), 'permission'],
    ['interaction', new Error(`takePhoto requires an interactive call site ${privateDetail}`), 'interaction'],
    ['missing device', Object.assign(new Error(privateDetail), { name: 'NotFoundError' }), 'no-device'],
    ['missing input', new Error(`尚未选择图片 ${privateDetail}`), 'missing-input'],
    ['unknown host failure', new Error(privateDetail), 'capture-failed'],
  ]) await t.test(name, async t => {
    const logs = [];
    t.mock.method(console, 'warn', (...args) => logs.push(args));
    const services = createServices(config, { media: { createCameraContext: () => ({ takePhoto() { throw error; } }) } });
    await assert.rejects(services.capture(), failure => {
      assert.equal(failure.code, 'CAMERA_CAPTURE');
      assert.equal(failure.stage, 'take-photo');
      assert.equal(failure.reason, reason);
      assert(!failure.message.includes(privateDetail));
      assert(!JSON.stringify(failure).includes('private-token'));
      return true;
    });
    assert.equal(logs.length, 1);
    const logged = JSON.parse(logs[0][1]);
    assert.equal(logged.stage, 'take-photo');
    assert.equal(logged.reason, reason);
    assert.deepEqual(Object.keys(logged).sort(), ['elapsedMs', 'reason', 'stage']);
    assert(!JSON.stringify(logs).includes(privateDetail));
  });
  for (const [size, reason] of [[0, 'empty'], [2, 'too-large']]) await t.test(reason, async t => {
    const logs = [];
    t.mock.method(console, 'warn', (...args) => logs.push(args));
    const services = createServices({ ...config, photoMaxBytes: 1 }, {
      media: { createCameraContext: () => ({ takePhoto: async () => ({ data: new ArrayBuffer(size) }) }) },
    });
    await assert.rejects(services.capture(), { code: 'CAMERA_CAPTURE', stage: 'validate-photo', reason });
    assert.equal(JSON.parse(logs[0][1]).photoBytes, size);
  });
});

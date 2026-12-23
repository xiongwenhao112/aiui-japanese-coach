import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSpeechRequest } from '../modules/speech-network.js';
import { createBailianSpeech } from '../modules/bailian-speech.js';
import { readPcmWav } from '../modules/wav.js';
import { pcmWav } from './wav-fixture.mjs';

test('native request uses JSON/text for synthesis and ArrayBuffer for audio, without fetch or stream readers', async () => {
  const calls = [];
  let active = 0;
  let peak = 0;
  const device = { request(options) {
    calls.push(options);
    active++; peak = Math.max(peak, active);
    queueMicrotask(() => {
      active--;
      options.success(options.url.endsWith('/chat/completions')
        ? { statusCode: 200, header: {}, data: JSON.stringify({ choices: [{ message: { content: 'りんご。' } }] }) }
        : options.method === 'POST'
        ? { statusCode: 200, header: {}, data: JSON.stringify({ output: { audio: { url: 'https://test.oss-cn-beijing.aliyuncs.com/clip.wav' } } }) }
        : { statusCode: 200, header: { 'Content-Length': '48' }, data: new Uint8Array(pcmWav()).buffer });
    });
    return { abort() {} };
  } };
  const request = createSpeechRequest(device);
  assert.equal(request.transport, 'wx.request');
  const speech = createBailianSpeech({ apiKey: 'test-key', requestIntervalMs: 0 }, request);
  const result = await speech.synthesize('平假名：りんご。罗马音：ringo。近似中文读音：林果。');
  assert.equal(peak, 1, 'The phone bridge must process one complete clip at a time');
  assert.equal(readPcmWav(result).sampleRate, 24000);
  const posts = calls.filter((call) => call.method === 'POST');
  const downloads = calls.filter((call) => call.method === 'GET');
  assert.equal(posts.length, 6, 'Five synthesis requests plus one independent Japanese content check');
  assert.equal(downloads.length, 5);
  assert(posts.every((call) => call.responseType === 'text' && call.dataType === 'json' && call.header.Authorization === 'Bearer test-key'));
  assert(downloads.every((call) => call.responseType === 'arraybuffer' && !call.header.Authorization));
});

test('native request cancellation aborts the task and ignores late success', async () => {
  let options;
  let aborted = 0;
  const request = createSpeechRequest({ request(value) { options = value; return { abort() { aborted++; } }; } });
  const controller = new AbortController();
  const operation = request('https://example.test', { method: 'GET', signal: controller.signal });
  const rejection = assert.rejects(operation, { name: 'AbortError' });
  controller.abort(); await rejection;
  assert.equal(aborted, 1);
  options.success({ statusCode: 200, data: new ArrayBuffer(2) });
  await assert.rejects(request('https://example.test', { method: 'GET', signal: controller.signal }), { name: 'AbortError' });
  assert.equal(aborted, 1, 'A pre-aborted request must not create a task');
});

test('native response preserves HTTP errors and rejects oversized declared audio at header arrival', async () => {
  const request = createSpeechRequest({ request(options) {
    queueMicrotask(() => options.success({ statusCode: 401, header: { 'Content-Type': 'application/json' }, data: { code: 'InvalidApiKey' } }));
    return { abort() {} };
  } });
  const result = await request('https://example.test', { method: 'POST' });
  assert.equal(result.status, 401); assert.equal(result.ok, false);
  assert.equal(result.headers.get('content-type'), 'application/json');
  assert.deepEqual(await result.json(), { code: 'InvalidApiKey' });
  let aborted = false;
  const large = createSpeechRequest({ request() { return {
    abort() { aborted = true; }, onHeadersReceived(callback) { callback({ 'CONTENT-LENGTH': '9999999' }); },
  }; } });
  await assert.rejects(large('https://example.test', { method: 'GET' }), /大小限制/);
  assert(aborted);
});

test('native failure diagnostics omit raw errors, credentials and signed URLs', async (context) => {
  const messages = [];
  context.mock.method(console, 'warn', (...args) => messages.push(args.join(' ')));
  const request = createSpeechRequest({ request(options) {
    queueMicrotask(() => options.fail({ errMsg: 'DNS private-test-key https://secret.example/?Signature=secret' }));
    return { abort() {} };
  } });
  const speech = createBailianSpeech({ apiKey: 'private-test-key' }, request);
  await assert.rejects(speech.synthesize('ほん'), /S1/);
  assert(messages.some((value) => value.includes('wx.request') && value.includes('dns')));
  assert(!messages.join(' ').match(/private-test-key|secret\.example|Signature/));
});

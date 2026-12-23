import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRemoteSpeech } from '../modules/remote-speech.js';
import { createSpeechRequest } from '../modules/speech-network.js';
import { SPEECH_VALIDATION_VERSION } from '../modules/speech-validation.js';
import { pcmWav } from './wav-fixture.mjs';

const settings = { endpoint: 'https://speech.example/v1/speech', timeoutMs: 1000 };
const headers = { 'Content-Type': 'audio/wav', 'X-Speech-Validation': String(SPEECH_VALIDATION_VERSION) };
const card = { japanese: '本', reading: 'ほん', dictionaryStatus: 'matched', dictionaryCandidate: 'test:0' };

test('verified gateway uses binary POST through wx and sends no upstream credential', async () => {
  let calls = 0;
  const request = createSpeechRequest({ request(options) {
    calls++;
    assert.equal(options.method, 'POST');
    assert.equal(options.responseType, 'arraybuffer');
    assert.equal(options.header.Authorization, undefined);
    assert.equal(options.header['X-Study-Token'], 'app-token');
    const payload = JSON.parse(options.data);
    assert.equal(payload.text, 'ほん');
    assert.equal(payload.card.hiragana, 'ほん');
    assert.equal(payload.card.dictionaryCandidate, 'test:0');
    const wav = pcmWav();
    queueMicrotask(() => options.success({ statusCode: 200, header: headers,
      data: wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) }));
    return { abort() {} };
  } });
  const bytes = await createRemoteSpeech({ ...settings, token: 'app-token' }, request).synthesize('ほん', undefined, card);
  assert(bytes.length > 44);
  assert.equal(calls, 1);
});

test('gateway fails closed on missing validation, malformed or overlong content', async () => {
  for (const response of [
    () => new Response(pcmWav(), { headers: { 'Content-Type': 'audio/wav' } }),
    () => new Response('<html>broken</html>', { headers }),
    () => new Response(pcmWav(Array(24000 * 4).fill(1)), { headers }),
    () => new Response(pcmWav(), { headers: { ...headers, 'X-Speech-Validation': 'old' } }),
  ]) await assert.rejects(createRemoteSpeech(settings, async () => response()).synthesize('ほん', undefined, card));
});

test('gateway exposes actionable errors without propagating credentials or URLs', async () => {
  for (const [status, message] of [[429, /繁忙/], [401, /配置/], [422, /重新核对/], [503, /重试/]]) {
    await assert.rejects(createRemoteSpeech(settings, async () => new Response('private', { status }))
      .synthesize('ほん', undefined, card), message);
  }
  await assert.rejects(createRemoteSpeech(settings, async () => { throw new Error('token=secret https://private'); })
    .synthesize('ほん', undefined, card), { message: '发音网络连接失败，点选重试。' });
});

test('gateway bounds an unresponsive native bridge and does not start an aborted request', async () => {
  await assert.rejects(createRemoteSpeech({ ...settings, timeoutMs: 10 }, () => new Promise(() => {}))
    .synthesize('ほん', undefined, card), /超时/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(createRemoteSpeech(settings, () => assert.fail('must not request'))
    .synthesize('ほん', controller.signal, card), { name: 'AbortError' });
});

test('gateway accepts only configured HTTPS and single-word kana input', async () => {
  for (const endpoint of ['http://speech.example/v1/speech', 'https://user:password@speech.example/v1/speech']) {
    assert.throws(() => createRemoteSpeech({ endpoint }, fetch));
  }
  await assert.rejects(createRemoteSpeech(settings, () => assert.fail('must not request'))
    .synthesize('平假名：ほん。', undefined, card));
});

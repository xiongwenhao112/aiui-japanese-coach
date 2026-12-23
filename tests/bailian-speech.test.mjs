import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBailianSpeech } from '../modules/bailian-speech.js';
import { createServices, Cancelled } from '../modules/services.js';
import config from '../config.js';
import { readPcmWav } from '../modules/wav.js';
import { synthesisRequest } from '../modules/speech-protocol.js';
import { pcmWav } from './wav-fixture.mjs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const text = '平假名：りんご。罗马音：ringo。近似中文读音：林果。';
const settings = () => ({ apiKey: 'private-test-key', region: 'cn', model: 'qwen3-tts-flash', voice: 'Cherry', requestIntervalMs: 0 });
const flush = () => new Promise((resolve) => setImmediate(resolve));

function provider() {
  const requests = [];
  const payloads = [];
  const request = async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith('/chat/completions')) return Response.json({ choices: [{ message: {
      content: payloads.findLast(({ input }) => input.language_type === 'Japanese').input.text,
    } }] });
    if (options.method === 'POST') {
      payloads.push(JSON.parse(options.body));
      return Response.json({ output: { audio: { url: `http://test.oss-cn-beijing.aliyuncs.com/${payloads.length}.wav` } } });
    }
    const value = Number(new URL(url).pathname.match(/\d+/)[0]);
    const wav = pcmWav([value]);
    wav.writeUInt32LE(0x7fffffbf, 4); wav.writeUInt32LE(0x7fffff9b, 40);
    return new Response(wav);
  };
  return { request, requests, payloads };
}

function player(context) {
  const players = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'AudioPlayer');
  context.after(() => { if (previous) Object.defineProperty(globalThis, 'AudioPlayer', previous); else delete globalThis.AudioPlayer; });
  globalThis.AudioPlayer = class {
    constructor() { players.push(this); }
    onEnded(callback) { this.end = callback; }
    onError(callback) { this.error = callback; }
    setBuffer(bytes) { this.bytes = bytes; }
    play() { this.playing = true; }
    destroy() { this.destroyed = true; }
  };
  return players;
}

test('direct provider pins both languages, reuses Japanese, joins WAV and sends credentials only to synthesis', async () => {
  const upstream = provider();
  const speech = createBailianSpeech(settings(), upstream.request);
  const result = await speech.synthesize(text);
  const audio = readPcmWav(result);
  assert(result instanceof Uint8Array);
  assert.deepEqual(upstream.payloads.map(({ input }) => [input.text, input.language_type]), [
    ['平假名。', 'Chinese'], ['りんご。', 'Japanese'], ['罗马音。', 'Chinese'],
    ['近似中文读音。', 'Chinese'], ['林果', 'Chinese'],
  ]);
  const pcm = new DataView(audio.pcm.buffer);
  const stride = 2 + 24000 * 0.18 * 2;
  assert.deepEqual(Array.from({ length: 6 }, (_, index) => pcm.getInt16(index * stride, true)), [1, 2, 3, 2, 4, 5]);
  for (const { url, options } of upstream.requests) {
    assert(url.startsWith('https://'));
    if (options.method === 'POST') assert.equal(options.headers.Authorization, 'Bearer private-test-key');
    else { assert.equal(options.headers, undefined); assert.equal(options.redirect, 'error'); }
  }
  await speech.synthesize(text);
  assert.equal(upstream.payloads.length, 5, 'Replay must not bill another synthesis');
  await speech.synthesize('平假名：ほん。罗马音：hon。近似中文读音：洪。');
  assert.equal(upstream.payloads.length, 7, 'Another word must reuse the three labels');
});

test('card direct mode waits for actual playback completion and does not use the host or gateway', async (context) => {
  const upstream = provider();
  context.mock.method(globalThis, 'fetch', upstream.request);
  const players = player(context);
  const services = createServices({ ...config, bailianSpeech: settings(), speechEndpoint: 'https://must-not-use.test/api/speech' });
  let complete = false;
  const operation = services.listen({ reading: 'りんご' }).then(() => { complete = true; });
  await flush();
  assert.equal(players.length, 1);
  assert.equal(players[0].playing, true);
  assert.equal(complete, false);
  assert.equal(readPcmWav(players[0].bytes).channels, 1);
  players[0].end();
  await operation;
  assert.equal(complete, true);
  assert.equal(players[0].destroyed, true);
  assert(upstream.requests.every(({ url }) => !url.includes('must-not-use')));
});

test('cancelling a direct request aborts pending traffic and cannot poison the next card', async (context) => {
  const upstream = provider();
  let first = true;
  context.mock.method(globalThis, 'fetch', (url, options) => {
    if (!first) return upstream.request(url, options);
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('private transport detail'))));
  });
  const players = player(context);
  const services = createServices({ ...config, bailianSpeech: settings() });
  const operation = services.listen({ reading: 'りんご' });
  const rejection = assert.rejects(operation, Cancelled);
  await flush(); services.cancel(); await rejection;
  assert.equal(players.length, 0);
  first = false;
  const next = services.listen({ reading: 'りんご' });
  await flush();
  assert.equal(players.length, 1);
  players[0].end(); await next;
});

test('direct speech cancels rate waits and times out a stalled request without leaking its error', async () => {
  const controller = new AbortController();
  const upstream = provider();
  const speech = createBailianSpeech({ ...settings(), requestIntervalMs: 10000 }, upstream.request);
  const operation = speech.synthesize(text, controller.signal);
  const rejection = assert.rejects(operation, { name: 'AbortError' });
  await flush(); controller.abort(); await rejection;
  const before = upstream.requests.length;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(upstream.requests.length, before);
  const stalled = createBailianSpeech({ ...settings(), requestTimeoutMs: 10 }, (url, options) =>
    new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('secret-key-and-url')))));
  await assert.rejects(stalled.synthesize('ほん'), { message: '语音请求超时（S1），请重试。' });
});

test('a native bridge that ignores abort still settles on the request deadline', async () => {
  const speech = createBailianSpeech({ ...settings(), requestTimeoutMs: 10 }, () => new Promise(() => {}));
  await assert.rejects(speech.synthesize('ほん'), /语音请求超时（S1）/);
});

test('complete bundled lessons play with no credential, no provider call, and correct language order', async () => {
  const resources = {
    'Chinese:平假名。': pcmWav([1]), 'Japanese:きーぼーど': pcmWav([2]),
    'Chinese:罗马音。': pcmWav([3]), 'Chinese:近似中文读音。': pcmWav([4]),
    'Chinese:基波多': pcmWav([5]),
  };
  const speech = createBailianSpeech({}, () => assert.fail('Bundled lesson must work offline'), resources);
  const bytes = await speech.synthesize('平假名：きーぼーど。罗马音：kībōdo。近似中文读音：基波多。');
  const pcm = readPcmWav(bytes).pcm;
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const stride = 2 + 24000 * 0.18 * 2;
  assert.deepEqual(Array.from({ length: 6 }, (_, i) => view.getInt16(i * stride, true)), [1, 2, 3, 2, 4, 5]);
});

test('bundled labels reduce a new word to two syntheses and do not replace Japanese with a Chinese hint', async () => {
  const upstream = provider();
  const resources = { 'Chinese:平假名。': pcmWav(), 'Chinese:罗马音。': pcmWav(), 'Chinese:近似中文读音。': pcmWav() };
  await createBailianSpeech(settings(), upstream.request, resources).synthesize(text);
  assert.deepEqual(upstream.payloads.map(({ input }) => [input.text, input.language_type]), [['りんご。', 'Japanese'], ['林果', 'Chinese']]);
});

test('direct provider reports authorization and quota errors, rejecting invalid URLs and malformed audio', async () => {
  await assert.rejects(createBailianSpeech({}).synthesize(text), /语音密钥/);
  for (const status of [401, 403]) {
    const speech = createBailianSpeech(settings(), async () => Response.json({}, { status }));
    await assert.rejects(speech.synthesize(text), /密钥或模型权限/);
  }
  const throttled = createBailianSpeech(settings(), async () => Response.json({}, { status: 429, headers: { 'Retry-After': '11' } }));
  await assert.rejects(throttled.synthesize(text), /请求较多/);
  for (const url of ['http://127.0.0.1/private', 'https://test.aliyuncs.com@evil.example/secret', 'not-a-url']) {
    const speech = createBailianSpeech(settings(), async () => Response.json({ output: { audio: { url } } }));
    await assert.rejects(speech.synthesize('ほん'), /有效音频/);
  }
  const malformed = createBailianSpeech(settings(), async (url, options) => options.method === 'POST'
    ? Response.json({ output: { audio: { url: 'https://test.oss-cn-beijing.aliyuncs.com/clip.wav' } } })
    : new Response('<html>error</html>'));
  await assert.rejects(malformed.synthesize('ほん'), /WAV/);
});

test('short audio supports a device response with arrayBuffer and no stream reader', async () => {
  const wav = pcmWav([100, -100]);
  const request = async (url, options) => url.endsWith('/chat/completions')
    ? Response.json({ choices: [{ message: { content: '本。' } }] }) : options.method === 'POST'
    ? Response.json({ output: { audio: { url: 'https://test.oss-cn-beijing.aliyuncs.com/clip.wav' } } })
    : { status: 200, ok: true, headers: new Headers(), arrayBuffer: async () =>
      wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) };
  const result = await createBailianSpeech(settings(), request).synthesize('ほん');
  assert.equal(readPcmWav(result).pcm.length, 4);
});

test('synthesis connection, response parsing, audio download and audio reads have distinct error stages', async () => {
  const location = { output: { audio: { url: 'https://test.oss-cn-beijing.aliyuncs.com/clip.wav' } } };
  const secretError = () => { throw new Error('private-test-key https://secret.example/?Signature=secret'); };
  const scenarios = [
    ['S1', secretError],
    ['S2', async () => ({ status: 200, ok: true, headers: new Headers(), json: secretError })],
    ['A1', async (url, options) => options.method === 'POST' ? Response.json(location) : secretError()],
    ['A2', async (url, options) => options.method === 'POST' ? Response.json(location) :
      { status: 200, ok: true, headers: new Headers(), arrayBuffer: secretError }],
  ];
  for (const [stage, request] of scenarios) {
    await assert.rejects(createBailianSpeech(settings(), request).synthesize('ほん'), (error) => {
      assert(error.message.includes(stage));
      assert(!/private-test-key|secret\.example|Signature/.test(error.message));
      return true;
    });
  }
});

test('Japanese requests use reviewed spelling and a terminator, without examples or explanations', () => {
  for (const [reading, japanese] of [['もにたー', 'モニター'], ['がめん', '画面'], ['つくえ', '机'], ['かべ', '壁'], ['ほん', '本']]) {
    const request = synthesisRequest({ text: reading, language: 'Japanese' }, settings());
    assert.equal(request.input.text, `${japanese}。`);
    assert.equal(request.input.language_type, 'Japanese');
  }
  assert.equal(synthesisRequest({ text: 'れいぞうこ', language: 'Japanese' }, settings()).input.text, 'れいぞうこ。');
  assert.equal(synthesisRequest({ text: '平假名。', language: 'Chinese' }, settings()).input.text, '平假名。');
});

test('overlong Japanese clips are regenerated once and never cached or played as a long sentence', async () => {
  let attempts = 0;
  let excessive = true;
  const speech = createBailianSpeech(settings(), async (url, options) => {
    if (url.endsWith('/chat/completions')) return Response.json({ choices: [{ message: { content: '壁。' } }] });
    if (options.method === 'POST') {
      attempts++;
      return Response.json({ output: { audio: { url: 'https://test.oss-cn-beijing.aliyuncs.com/clip.wav' } } });
    }
    return new Response(excessive ? pcmWav(Array(24000 * 3).fill(100)) : pcmWav());
  });
  await assert.rejects(speech.synthesize('かべ'), /日语发音异常偏长/);
  assert.equal(attempts, 2);
  excessive = false;
  await speech.synthesize('かべ');
  assert.equal(attempts, 3, 'Failed clips must not be retained in cache');
  await speech.synthesize('かべ');
  assert.equal(attempts, 3, 'The successful replacement can be reused');
});

test('the five bundled word clips match their audit hashes and remain short valid Japanese assets', async () => {
  const manifest = JSON.parse(await readFile(new URL('../assets/pronunciations/manifest.json', import.meta.url)));
  assert.equal(manifest.entries.length, 5);
  for (const entry of manifest.entries) {
    const bytes = await readFile(new URL('../assets/pronunciations/' + entry.file, import.meta.url));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256);
    const wav = readPcmWav(bytes);
    assert.equal(wav.sampleRate, 24000);
    assert(wav.pcm.length / wav.blockAlign / wav.sampleRate < 1);
  }
});

test('a bundled Japanese word is reused twice and never regenerated by the online model', async () => {
  const upstream = provider();
  const local = pcmWav([1234]);
  const speech = createBailianSpeech(settings(), upstream.request, { 'ほん': new Blob([local]) });
  const result = await speech.synthesize('平假名：ほん。罗马音：hon。近似中文读音：洪。');
  assert(upstream.payloads.every(({ input }) => input.language_type === 'Chinese'));
  assert.equal(upstream.payloads.length, 4);
  const pcm = readPcmWav(result).pcm;
  const view = new DataView(pcm.buffer);
  const stride = 2 + 24000 * 0.18 * 2;
  assert.equal(view.getInt16(stride, true), 1234);
  assert.equal(view.getInt16(stride * 3, true), 1234);
});

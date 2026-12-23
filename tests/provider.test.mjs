import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateText, speechSegments, speechEndpoint, synthesizeJapanese } from '../speech-service/provider.mjs';
import { readPcmWav } from '../speech-service/wav.mjs';
import { pcmWav } from './wav-fixture.mjs';

test('speech gateway validates text and sends Japanese language explicitly', async () => {
  const wav = pcmWav();
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, options });
    return calls.length === 1
      ? Response.json({ output: { audio: { url: 'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/test.wav' } } })
      : new Response(wav, { headers: { 'content-type': 'audio/wav' } });
  };
  const result = await synthesizeJapanese('ほん', { apiKey: 'test-key' }, request);
  assert.equal(result.length, 48);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.input.language_type, 'Japanese');
  assert.equal(body.input.text, 'ほん');
  assert.equal(calls[1].options.redirect, 'error');
  assert(calls[1].url.startsWith('https://'));
});
test('speech gateway rejects non-audio responses, private URLs and invalid text', async () => {
  assert.throws(() => validateText('请朗读这段话'), /假名/);
  assert.throws(() => validateText('あ'.repeat(81)), /80/);
  await assert.rejects(synthesizeJapanese('ほん', { apiKey: 'test' }, async () =>
    Response.json({ output: { audio: { url: 'http://127.0.0.1/secret' } } })), /有效音频/);
  await assert.rejects(synthesizeJapanese('ほん', {}), /尚未配置/);
});

test('speech gateway pins Japanese and Chinese separately and preserves the lesson order', async () => {
  const text = '平假名：りんご。罗马音：ringo。近似中文读音：林果。';
  const payloads = [];
  const values = new Map();
  const request = async (url, options) => {
    if (options.method === 'POST') {
      const payload = JSON.parse(options.body);
      payloads.push(payload.input);
      const clip = `https://test.oss-cn-beijing.aliyuncs.com/${payloads.length}.wav`;
      values.set(clip, pcmWav([payloads.length]));
      return Response.json({ output: { audio: { url: clip } } });
    }
    return new Response(values.get(url));
  };
  assert.equal(validateText(text), text);
  const result = readPcmWav(await synthesizeJapanese(text, { apiKey: 'test-key', requestIntervalMs: 0 }, request));
  assert.deepEqual(payloads.map(({ text, language_type }) => [text, language_type]), [
    ['平假名。', 'Chinese'], ['りんご', 'Japanese'], ['罗马音。', 'Chinese'],
    ['近似中文读音。', 'Chinese'], ['林果', 'Chinese'],
  ]);
  const stride = 2 + 24000 * 0.18 * 2;
  assert.deepEqual(Array.from({ length: 6 }, (_, index) => result.pcm.readInt16LE(index * stride)), [1, 2, 3, 2, 4, 5]);
  assert.throws(() => validateText('平假名：りんご。近似中文读音：林果。'), /三段/);
});

test('romanization reuses Japanese reading and missing romanization stays a Chinese explanation', () => {
  const segments = speechSegments('平假名：りんご。罗马音：ringo。近似中文读音：林果。');
  assert.deepEqual(segments[1], { text: 'りんご', language: 'Japanese' });
  assert.deepEqual(segments[3], segments[1]);
  assert.deepEqual(segments[5], { text: '林果', language: 'Chinese' });
  assert.deepEqual(speechSegments('平假名：のーと。罗马音：暂缺。近似中文读音：诺托。')[3],
    { text: '暂缺', language: 'Chinese' });
});

test('segment caches reuse the Japanese clip but regenerate after the voice changes', async () => {
  const payloads = [];
  const settings = { apiKey: 'test', requestIntervalMs: 0 };
  const request = async (url, options) => {
    if (options.method === 'POST') {
      payloads.push(JSON.parse(options.body).input);
      return Response.json({ output: { audio: { url: 'https://test.oss-cn-beijing.aliyuncs.com/clip.wav' } } });
    }
    return new Response(pcmWav());
  };
  const text = '平假名：りんご。罗马音：ringo。近似中文读音：林果。';
  await synthesizeJapanese(text, settings, request);
  const before = payloads.length;
  await synthesizeJapanese(text, settings, request);
  assert.equal(payloads.length, before);
  settings.voice = 'other-voice';
  await synthesizeJapanese(text, settings, request);
  assert(payloads.slice(before).every((payload) => payload.voice === 'other-voice'));
  assert.equal(payloads.length, before * 2);
});

test('workspace API hosts keep the correct region and synthesis path', () => {
  assert.equal(speechEndpoint({ region: 'cn', apiHost: 'llm-example.cn-beijing.maas.aliyuncs.com' }),
    'https://llm-example.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');
  assert.throws(() => speechEndpoint({ region: 'cn', apiHost: 'llm-example.ap-southeast-1.maas.aliyuncs.com' }), /地域/);
  assert.throws(() => speechEndpoint({ apiHost: 'example.com' }), /API Host/);
});

test('provider request throttling backs off and retries without exposing credentials', async () => {
  let attempts = 0;
  const pauses = [];
  const request = async (url, options) => {
    if (options.method === 'POST') {
      attempts++;
      if (attempts === 1) return Response.json({ code: 'Throttling.RateQuota' }, { status: 429, headers: { 'Retry-After': '1' } });
      return Response.json({ output: { audio: { url: 'https://test.oss-cn-beijing.aliyuncs.com/clip.wav' } } });
    }
    return new Response(pcmWav());
  };
  const result = await synthesizeJapanese('りんご', {
    apiKey: 'test', requestIntervalMs: 0, pause: async (milliseconds) => { pauses.push(milliseconds); },
  }, request);
  assert.equal(attempts, 2);
  assert.deepEqual(pauses, [1000]);
  assert.equal(readPcmWav(result).sampleRate, 24000);
});

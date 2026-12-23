import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBailianSpeech } from '../modules/bailian-speech.js';
import { pcmWav } from './wav-fixture.mjs';

const settings = { apiKey: 'fixture-key', requestIntervalMs: 0 };
const url = 'https://test.oss-cn-beijing.aliyuncs.com/word.wav';
const transcript = () => Response.json({ choices: [{ message: { content: '本' } }] });
const location = () => Response.json({ output: { audio: { url } } });

test('ASR network retry reuses synthesis and downloaded bytes, but cannot play unfinished work', async () => {
  let tts = 0, downloads = 0, asr = 0;
  const speech = createBailianSpeech(settings, async (url, options) => {
    if (url.endsWith('/chat/completions')) {
      if (++asr === 1) throw new Error('temporary failure');
      return transcript();
    }
    if (options.method === 'POST') { tts++; return location(); }
    downloads++; return new Response(pcmWav());
  });
  await assert.rejects(speech.synthesize('ほん'), /核验连接失败/);
  assert.equal(speech.canPrepareLocally('ほん'), false);
  await speech.synthesize('ほん');
  assert.deepEqual([tts, downloads, asr], [1, 1, 2]);
  assert.equal(speech.canPrepareLocally('ほん'), true);
  await speech.synthesize('ほん');
  assert.deepEqual([tts, downloads, asr], [1, 1, 2]);
});

test('server download and independent ASR overlap, waiting for both before readiness', async () => {
  const download = Promise.withResolvers(), verify = Promise.withResolvers();
  let downloading = false, verifying = false, finished = false;
  const speech = createBailianSpeech({ ...settings, parallelVerification: true }, async (url, options) => {
    if (url.endsWith('/chat/completions')) { verifying = true; await verify.promise; return transcript(); }
    if (options.method === 'POST') return location();
    downloading = true; await download.promise; return new Response(pcmWav());
  });
  const work = speech.synthesize('ほん').then(() => { finished = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(downloading, true); assert.equal(verifying, true);
  verify.resolve(); await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finished, false);
  download.resolve(); await work;
});

test('content mismatch discards the partial clip and regenerates before reuse', async () => {
  let tts = 0, downloads = 0, asr = 0;
  const speech = createBailianSpeech(settings, async (url, options) => {
    if (url.endsWith('/chat/completions')) {
      asr++;
      return Response.json({ choices: [{ message: { content: asr === 1 ? 'これは本です' : '本' } }] });
    }
    if (options.method === 'POST') { tts++; return location(); }
    downloads++; return new Response(pcmWav());
  });
  await speech.synthesize('ほん');
  assert.deepEqual([tts, downloads, asr], [2, 2, 2]);
});

test('cancellation keeps completed stages, and clear releases all resumable work', async () => {
  let tts = 0, asr = 0;
  const controller = new AbortController();
  const speech = createBailianSpeech(settings, async (url, options) => {
    if (url.endsWith('/chat/completions')) {
      if (++asr === 1) { controller.abort(); return new Promise(() => {}); }
      return transcript();
    }
    if (options.method === 'POST') { tts++; return location(); }
    return new Response(pcmWav());
  });
  await assert.rejects(speech.synthesize('ほん', controller.signal), { name: 'AbortError' });
  await speech.synthesize('ほん'); assert.equal(tts, 1);
  speech.clear();
  await speech.synthesize('ほん'); assert.equal(tts, 2);
});

test('server retries one transient upstream connection failure within the job, never permissions', async () => {
  let attempts = 0;
  const speech = createBailianSpeech({ ...settings, retryNetworkErrors: true }, async (url, options) => {
    if (url.endsWith('/chat/completions')) return transcript();
    if (options.method === 'POST') {
      if (++attempts === 1) throw new Error('temporary connection failure');
      return location();
    }
    return new Response(pcmWav());
  });
  await speech.synthesize('ほん');
  assert.equal(attempts, 2);
  let denied = 0;
  await assert.rejects(createBailianSpeech({ ...settings, retryNetworkErrors: true },
    async () => { denied++; return new Response('', { status: 401 }); }).synthesize('ほん'), /权限/);
  assert.equal(denied, 1);
});

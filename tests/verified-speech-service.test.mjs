import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createVerifiedSpeechServer } from '../speech-service/verified-server.mjs';
import { openVerifiedCache, sha256 } from '../speech-service/verified-cache.mjs';
import { SPEECH_VALIDATION_VERSION } from '../modules/speech-validation.js';
import { pcmWav } from './wav-fixture.mjs';

const body = (text = 'りんご') => ({
  text, card: { japanese: text, hiragana: text, dictionaryStatus: 'ai' },
});
const gate = () => {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
};
function upstream(options = {}) {
  const calls = { synthesis: 0, download: 0, verification: 0 };
  const clips = new Map();
  const request = async (url, init) => {
    if (url.endsWith('/chat/completions')) {
      calls.verification++;
      const payload = JSON.parse(init.body);
      const clipUrl = payload.messages[0].content[0].input_audio.data;
      await options.hold?.promise;
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return Response.json({ choices: [{ message: { content: options.wrong ? 'これは長い文章です' : clips.get(clipUrl) } }] });
    }
    if (init.method === 'POST') {
      calls.synthesis++;
      const text = JSON.parse(init.body).input.text;
      const clipUrl = `https://fixture.oss-cn-beijing.aliyuncs.com/${calls.synthesis}.wav`;
      clips.set(clipUrl, text);
      return Response.json({ output: { audio: { url: clipUrl } } });
    }
    calls.download++;
    return new Response(pcmWav([1000, -1000]));
  };
  return { calls, request };
}
async function temporary(context) {
  const folder = await mkdtemp(join(tmpdir(), 'aiui-verified-speech-'));
  context.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}
async function start(context, cacheDirectory, provider, settings = {}, dictionary) {
  const logs = [];
  const server = await createVerifiedSpeechServer({ apiKey: 'fixture-key', cacheDirectory,
    requestIntervalMs: 0, ...settings }, { request: provider.request, dictionary, logger: (item) => logs.push(item) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let stopped = false;
  const close = async () => {
    if (stopped) return;
    stopped = true;
    server.stopPreparation();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  context.after(close);
  const url = `http://127.0.0.1:${server.address().port}`;
  return { server, url, close, logs, post: (value = body(), headers = {}) => fetch(`${url}/v1/speech`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(value),
  }) };
}
async function until(predicate) {
  const end = Date.now() + 2000;
  while (!(await predicate())) {
    if (Date.now() > end) throw new Error('Condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('verified speech serves only checked WAV and reuses persistent audio after restart', async (context) => {
  const cache = await temporary(context);
  const firstProvider = upstream();
  const first = await start(context, cache, firstProvider);
  const result = await first.post();
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('x-speech-validation'), String(SPEECH_VALIDATION_VERSION));
  assert.equal(result.headers.get('x-speech-cache'), 'miss');
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), pcmWav([1000, -1000]));
  assert.deepEqual(firstProvider.calls, { synthesis: 1, download: 1, verification: 1 });
  await first.close();
  const secondProvider = upstream();
  const second = await start(context, cache, secondProvider);
  const hit = await second.post();
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get('x-speech-cache'), 'hit');
  assert.deepEqual(secondProvider.calls, { synthesis: 0, download: 0, verification: 0 });
  assert(first.logs.every((record) => !JSON.stringify(record).includes('fixture-key')));
  const health = await (await fetch(`${second.url}/health`)).json();
  assert.equal(health.validationVersion, SPEECH_VALIDATION_VERSION);
  assert.equal(health.cache.entries, 1);
});

test('concurrent same-word clients share one complete synthesis and verification', async (context) => {
  const hold = gate();
  const provider = upstream({ hold });
  const service = await start(context, await temporary(context), provider, { trustLocalProxy: true });
  const first = service.post(body(), { 'X-Real-IP': '192.0.2.1' });
  const second = service.post(body(), { 'X-Real-IP': '192.0.2.2' });
  await until(() => provider.calls.verification === 1);
  hold.release();
  const results = await Promise.all([first, second]);
  assert(results.every((result) => result.status === 200));
  assert.deepEqual(results.map((result) => result.headers.get('x-speech-cache')).sort(), ['miss', 'shared']);
  assert.deepEqual(provider.calls, { synthesis: 1, download: 1, verification: 1 });
});

test('bad transcripts never enter disk cache or return a verified response', async (context) => {
  const cache = await temporary(context);
  const provider = upstream({ wrong: true });
  const service = await start(context, cache, provider);
  const response = await service.post();
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('x-speech-validation'), null);
  assert.equal((await response.json()).code, 'SPEECH_PREPARATION_FAILED');
  assert.equal(provider.calls.synthesis, 2, 'One permitted regeneration also has to pass');
  assert.deepEqual((await readdir(cache)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name)), []);
  const terminal = service.logs.find((record) => record.event === 'speech');
  assert.equal(terminal.reason, 'JAPANESE_CONTENT_MISMATCH');
  assert.equal(terminal.stage, 'V2');
  assert.doesNotMatch(JSON.stringify(terminal), /これは|りんご|fixture-key|aliyuncs/);
});

test('cache checksum, validation version and voice changes cannot reuse stale audio', async (context) => {
  const cache = await temporary(context);
  const first = await start(context, cache, upstream());
  assert.equal((await first.post()).status, 200);
  await first.close();
  const name = (await readdir(cache)).find((name) => /^[a-f0-9]{64}\.json$/.test(name));
  const original = JSON.parse(await readFile(join(cache, name), 'utf8'));
  await writeFile(join(cache, name), JSON.stringify({ ...original, validationVersion: SPEECH_VALIDATION_VERSION - 1 }));
  const newProvider = upstream();
  const second = await start(context, cache, newProvider);
  assert.equal((await second.post()).headers.get('x-speech-cache'), 'miss');
  assert.equal(newProvider.calls.verification, 1);
  await second.close();
  await writeFile(join(cache, name), JSON.stringify({ ...original, checksum: 'damaged' }));
  const thirdProvider = upstream();
  const third = await start(context, cache, thirdProvider);
  assert.equal((await third.post()).status, 200);
  assert.equal(thirdProvider.calls.verification, 1);
  await third.close();
  const voiceProvider = upstream();
  const fourth = await start(context, cache, voiceProvider, { voice: 'DifferentVoice' });
  assert.equal((await fourth.post()).headers.get('x-speech-cache'), 'miss');
  assert.equal(voiceProvider.calls.verification, 1);
});

test('server verifies dictionary identity and ignores forged client kanji for AI words', async (context) => {
  const provider = upstream();
  const dictionary = { info: { edition: 'test-edition' }, lookup: async (japanese, reading) =>
    japanese === '本' && reading === 'ほん' ? [
      { key: '123:0:0', entryId: '123', sense: 0, japanese: '本', reading: 'ほん' },
    ] : [] };
  const service = await start(context, await temporary(context), provider, {}, dictionary);
  const valid = { text: 'ほん', card: { japanese: '本', hiragana: 'ほん',
    dictionaryStatus: 'matched', dictionaryCandidate: '123:0:0' } };
  assert.equal((await service.post(valid)).status, 200);
  const invalid = structuredClone(valid);
  invalid.card.japanese = '長い文章';
  assert.equal((await service.post(invalid)).status, 422);
  invalid.card.dictionaryStatus = 'ai';
  // AI spelling is not an independent accepted transcript. The provider
  // receives the reading (and may use only its existing curated safe aliases).
  assert.equal((await service.post(invalid)).status, 200);
  assert.equal(provider.calls.synthesis, 2);
  assert.equal((await service.post({ text: 'ほん', card: { ...valid.card, hiragana: 'いす' } })).status, 400);
  assert.equal((await service.post({ text: '日本語の文', card: valid.card })).status, 400);
});

test('global queue and per-owner bounds return Retry-After instead of unbounded work', async (context) => {
  const hold = gate();
  const provider = upstream({ hold });
  const service = await start(context, await temporary(context), provider,
    { concurrency: 1, maxQueued: 1, maxPerOwner: 3, trustLocalProxy: true });
  const first = service.post(body('りんご'), { 'X-Real-IP': '192.0.2.1' });
  await until(() => provider.calls.verification === 1);
  const second = service.post(body('ほん'), { 'X-Real-IP': '192.0.2.2' });
  await until(async () => (await (await fetch(`${service.url}/health`)).json()).queue.queued === 1);
  const health = await (await fetch(`${service.url}/health`)).json();
  assert.equal(health.queue.queued, 1);
  const rejected = await service.post(body('いす'), { 'X-Real-IP': '192.0.2.3' });
  assert.equal(rejected.status, 429);
  assert.equal(rejected.headers.get('retry-after'), '3');
  hold.release();
  assert((await Promise.all([first, second])).every((response) => response.status === 200));
});

test('per-IP limit trusts only configured local proxy and does not merge all proxy users', async (context) => {
  const service = await start(context, await temporary(context), upstream(), {
    requestsPerMinute: 1, trustLocalProxy: true,
  });
  assert.equal((await service.post(body(), { 'X-Real-IP': '192.0.2.1' })).status, 200);
  assert.equal((await service.post(body(), { 'X-Real-IP': '192.0.2.1' })).status, 429);
  assert.equal((await service.post(body(), { 'X-Real-IP': '192.0.2.2' })).status, 200);
  const noTrust = await start(context, await temporary(context), upstream(), { requestsPerMinute: 1 });
  assert.equal((await noTrust.post(body(), { 'X-Real-IP': '192.0.2.1' })).status, 200);
  assert.equal((await noTrust.post(body(), { 'X-Real-IP': '192.0.2.2' })).status, 429);
});

test('queue wait expires independently and releases the bounded queue slot', async (context) => {
  const hold = gate();
  const provider = upstream({ hold });
  const service = await start(context, await temporary(context), provider,
    { concurrency: 1, maxQueued: 1, queueTimeoutMs: 30 });
  const active = service.post(body());
  await until(() => provider.calls.verification === 1);
  const response = await service.post(body('ほん'));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'SPEECH_QUEUE_TIMEOUT');
  assert.equal(provider.calls.synthesis, 1);
  hold.release();
  assert.equal((await active).status, 200);
});

test('cache eviction is bounded and atomic records contain valid audio metadata', async (context) => {
  const directory = await temporary(context);
  const cache = await openVerifiedCache(directory, { maxEntries: 1, maxBytes: 4096 });
  const first = sha256('one');
  const second = sha256('two');
  await cache.put(first, SPEECH_VALIDATION_VERSION, pcmWav());
  await cache.put(second, SPEECH_VALIDATION_VERSION, pcmWav());
  assert.equal(await cache.get(first, SPEECH_VALIDATION_VERSION), null);
  assert(await cache.get(second, SPEECH_VALIDATION_VERSION));
  assert.equal(cache.stats().entries, 1);
  assert(cache.stats().bytes <= 4096);
  assert.deepEqual(await readdir(directory), [`${second}.json`]);
});

test('optional client token is checked without allowing key disclosure', async (context) => {
  const service = await start(context, await temporary(context), upstream(), { clientToken: 'test-client-token' });
  assert.equal((await service.post()).status, 401);
  assert.equal((await service.post(body(), { 'X-Study-Token': 'wrong' })).status, 401);
  assert.equal((await service.post(body(), { 'X-Study-Token': 'test-client-token' })).status, 200);
  const text = await (await fetch(`${service.url}/health`)).text();
  assert(!text.includes('fixture-key') && !text.includes('test-client-token'));
});

test('daily new-preparation budget survives restart but cached words remain available', async (context) => {
  const cache = await temporary(context);
  const first = await start(context, cache, upstream(), { dailyPreparations: 1 });
  assert.equal((await first.post()).status, 200);
  await first.close();
  const provider = upstream();
  const second = await start(context, cache, provider, { dailyPreparations: 1 });
  assert.equal((await second.post()).status, 200);
  const rejected = await second.post(body('ほん'));
  assert.equal(rejected.status, 429);
  assert.equal((await rejected.json()).code, 'DAILY_BUDGET');
  assert.equal(provider.calls.synthesis, 0);
});

test('per-owner job bound leaves room for a different client', async (context) => {
  const hold = gate();
  const provider = upstream({ hold });
  const service = await start(context, await temporary(context), provider, {
    concurrency: 2, maxPerOwner: 1, trustLocalProxy: true,
  });
  const first = service.post(body(), { 'X-Real-IP': '192.0.2.1' });
  await until(() => provider.calls.verification === 1);
  assert.equal((await service.post(body('ほん'), { 'X-Real-IP': '192.0.2.1' })).status, 429);
  const other = service.post(body('いす'), { 'X-Real-IP': '192.0.2.2' });
  await until(() => provider.calls.verification === 2);
  hold.release();
  assert((await Promise.all([first, other])).every((response) => response.status === 200));
});

test('task timeout and shutdown settle active requests without caching incomplete audio', async (context) => {
  const hold = gate();
  const provider = upstream({ hold });
  const cache = await temporary(context);
  const service = await start(context, cache, provider, { jobTimeoutMs: 40 });
  const pending = service.post();
  await until(() => provider.calls.verification === 1);
  const expired = await pending;
  assert.equal(expired.status, 504);
  hold.release();
  assert.deepEqual((await readdir(cache)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name)), []);

  const holdAgain = gate();
  const nextProvider = upstream({ hold: holdAgain });
  const next = await start(context, await temporary(context), nextProvider);
  const request = next.post();
  await until(() => nextProvider.calls.verification === 1);
  next.server.stopPreparation();
  assert.equal((await request).status, 503);
  holdAgain.release();
});

test('ordinary reading spaces are accepted exactly, but tabs and line breaks are rejected', async (context) => {
  const provider = upstream();
  const dictionary = { info: { edition: 'space-fixture' }, lookup: async (japanese, reading) =>
    japanese === 'テストケース' && reading === 'てすと けーす' ? [
      { key: '456:0:0', entryId: '456', sense: 0, japanese: 'テストケース', reading: 'てすと けーす' },
    ] : [] };
  const service = await start(context, await temporary(context), provider, {}, dictionary);
  const value = { text: 'てすと けーす', card: { japanese: 'テストケース', hiragana: 'てすと けーす',
    dictionaryStatus: 'matched', dictionaryCandidate: '456:0:0' } };
  assert.equal((await service.post(value)).status, 200);
  assert.equal((await service.post({ ...value, card: { ...value.card, hiragana: 'てすとけーす' } })).status, 400);
  for (const text of ['てすと\tけーす', 'てすと\nけーす', 'てすと\rけーす', 'てすと　けーす', '   ']) {
    assert.equal((await service.post(body(text))).status, 400);
  }
  assert.equal(provider.calls.synthesis, 1);
});

test('internal monitor rejects proxy paths, authenticates token and includes rejected requests', async (context) => {
  const service = await start(context, await temporary(context), upstream(), { monitorToken: 'local-monitor', requestsPerMinute: 1 });
  assert.equal((await fetch(`${service.url}/internal/metrics`)).status, 403);
  for (const header of ['X-Real-IP', 'Forwarded', 'X-Forwarded-For']) {
    assert.equal((await fetch(`${service.url}/internal/metrics`, { headers: { 'X-Monitor-Token': 'local-monitor', [header]: '127.0.0.1' } })).status, 403);
  }
  assert.equal((await service.post(body(), { 'X-Experience-Trace': 'test-scene-1' })).status, 200);
  assert.equal((await service.post()).status, 429);
  const response = await fetch(`${service.url}/internal/metrics`, { headers: { 'X-Monitor-Token': 'local-monitor' } });
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  const metrics = await response.json();
  assert.equal(metrics.speech.requests, 2);
  assert.equal(metrics.speech.rateLimited, 1);
  assert.equal(metrics.dailyBudget.used, 1);
  assert.equal(metrics.speech.cache.miss.count, 1);
  assert.equal(service.logs.find((item) => item.status === 200).traceId, 'test-scene-1');
  assert(!JSON.stringify(metrics).includes('test-scene-1'));
  assert(!JSON.stringify(metrics).includes('りんご'));
  assert(!JSON.stringify(metrics).includes('fixture-key'));
});

test('experience batches validate atomically, deduplicate finish and never mark incomplete traces successful', async (context) => {
  const service = await start(context, await temporary(context), upstream());
  const send = (value) => fetch(`${service.url}/v1/experience`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  const startEvent = { schema: 1, traceId: 'test-scene-1', event: 'start', elapsedMs: 0 };
  const finish = { ...startEvent, event: 'finish', elapsedMs: 1000, outcome: 'complete', total: 5, ready: 5, failed: 0 };
  assert.equal((await send({ schema: 1, appVersion: '0.8.0', events: [startEvent, { ...finish, photo: 'private' }] })).status, 400);
  let metrics = await (await fetch(`${service.url}/internal/metrics`)).json();
  assert.equal(metrics.experience.starts, 0, 'No partial acceptance of a bad batch');
  assert.equal((await send(startEvent)).status, 202);
  metrics = await (await fetch(`${service.url}/internal/metrics`)).json();
  assert.equal(metrics.experience.finishes, 0);
  const batch = { schema: 1, appVersion: '0.8.0', events: [startEvent, finish] };
  assert.equal((await (await send(batch)).json()).accepted, 1);
  assert.equal((await (await send(batch)).json()).accepted, 0);
  assert.equal((await send({ ...finish, ready: 4 })).status, 400);
  assert.equal((await send({ ...startEvent, traceId: 'secret@user.com' })).status, 400);
  assert.equal((await send({ ...startEvent, extra: 'x'.repeat(2100) })).status, 400);
  metrics = await (await fetch(`${service.url}/internal/metrics`)).json();
  assert.equal(metrics.experience.outcomes.complete, 1);
  assert.equal(metrics.experience.total, 5);
  assert.equal(metrics.experience.completion.p95Ms, 1000);
  assert(!JSON.stringify(metrics).includes('test-scene-1'));
});

test('telemetry rate limit remains separate from learning speech budget', async (context) => {
  const service = await start(context, await temporary(context), upstream());
  for (let i = 0; i < 61; i++) {
    const response = await fetch(`${service.url}/v1/experience`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schema: 1, event: 'start', traceId: `telemetry-${i}`, elapsedMs: 0 }) });
    assert.equal(response.status, i < 60 ? 202 : 429);
  }
  assert.equal((await service.post()).status, 200);
  const metrics = await (await fetch(`${service.url}/internal/metrics`)).json();
  assert.equal(metrics.counters.experienceRejected, 1);
  assert.equal(metrics.dailyBudget.used, 1);
});

test('experience HTTP accepts actual totals beyond ten while rejecting inconsistent and unsafe counts', async context => {
  const provider=upstream(),service=await start(context,await temporary(context),provider);
  const value={schema:1,traceId:'large-scene-1',event:'finish',elapsedMs:45000,outcome:'partial',total:47,ready:21,failed:26,
    wordDeferred:12,wordFailed:0,audioDeferred:0,audioFailed:14};
  const send=event=>fetch(`${service.url}/v1/experience`,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({schema:1,appVersion:'0.8.0',events:[event]})});
  assert.equal((await send(value)).status,202);
  assert.equal((await send({...value,ready:22})).status,400);
  assert.equal((await send({...value,total:Number.MAX_SAFE_INTEGER+1})).status,400);
  const metrics=await(await fetch(`${service.url}/internal/metrics`)).json();
  assert.equal(metrics.experience.total,47);assert.equal(metrics.experience.ready,21);
  assert.equal(metrics.experience.failureBreakdown.wordDeferred,12);
  assert.equal(metrics.experience.failureBreakdown.audioFailed,14);
  assert.deepEqual(provider.calls,{synthesis:0,download:0,verification:0});
});

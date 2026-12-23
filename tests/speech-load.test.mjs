import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import { runSpeechLoad } from '../tools/speech-load.mjs';
import { pcmWav } from './wav-fixture.mjs';
import { SPEECH_VALIDATION_VERSION } from '../modules/speech-validation.js';

const cases = [{ text: 'ほん', card: { japanese: '本', hiragana: 'ほん', dictionaryStatus: 'ai' } }];
const success = () => new Response(pcmWav(), { headers: {
  'x-speech-cache': 'hit', 'x-speech-validation': String(SPEECH_VALIDATION_VERSION),
} });

test('burst reaches eight simultaneous real localhost requests and waits two seconds between complete batches', async (context) => {
  let active = 0, observedPeak = 0;
  const starts = [], finishes = [], proxyHeaders = [];
  const service = createServer(async (req, res) => {
    active++;
    observedPeak = Math.max(observedPeak, active);
    starts.push(Date.now());
    proxyHeaders.push(req.headers['x-real-ip']);
    req.resume();
    await pause(45);
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'X-Speech-Cache': 'hit',
      'X-Speech-Validation': String(SPEECH_VALIDATION_VERSION) });
    res.end(pcmWav());
    active--;
    finishes.push(Date.now());
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  context.after(() => new Promise((done) => { service.closeAllConnections(); service.close(done); }));
  const report = await runSpeechLoad({ endpoint: `http://127.0.0.1:${service.address().port}/v1/speech`, cases,
    users: 8, requests: 16, concurrency: 8, burst: true, burstIntervalMs: 2000 });
  assert.equal(report.successful, 16);
  assert.equal(report.peakInFlight, 8);
  assert.equal(observedPeak, 8);
  assert.equal(report.config.mode, 'burst');
  assert.equal(report.config.burst.maxBatchSize, 8);
  assert.equal(report.config.burst.spacing, 'after-previous-batch-completes');
  assert.deepEqual(report.bursts.map((batch) => batch.size), [8, 8]);
  assert(report.bursts[1].startedAtMs - report.bursts[0].completedAtMs >= 1995);
  assert(starts[8] - Math.max(...finishes.slice(0, 8)) >= 1995);
  assert(proxyHeaders.every((value) => value === undefined), 'Public-mode requests do not simulate distinct IPs');
  assert.equal(report.cache.hit.count, 16);
});

test('a burst 429 finishes its current in-flight batch and never starts another batch', async () => {
  let calls = 0;
  const report = await runSpeechLoad({ endpoint: 'http://127.0.0.1/v1/speech', cases,
    users: 8, requests: 64, concurrency: 8, burst: true,
    request: async () => {
      const index = calls++;
      await pause(index ? 30 : 5);
      return index ? success() : new Response('limited', { status: 429, headers: { 'Retry-After': '60' } });
    } });
  assert.equal(calls, 8);
  assert.equal(report.requests, 8);
  assert.equal(report.stoppedOn429, true);
  assert.equal(report.rateLimited, 1);
  assert.equal(report.peakInFlight, 8);
  assert.equal(report.bursts.length, 1);
  assert.equal(report.results.find((row) => row.status === 429).retryAfter, '60');
});

test('429 response headers stop paced scheduling before a slow error body finishes', async () => {
  let calls = 0;
  const report = await runSpeechLoad({ endpoint: 'http://127.0.0.1/v1/speech', cases,
    users: 2, requests: 6, concurrency: 2, intervalMs: 250,
    request: async () => {
      calls++;
      return { status: 429, headers: new Headers({ 'Retry-After': '1' }),
        async arrayBuffer() { await pause(400); return new ArrayBuffer(0); } };
    } });
  assert.equal(calls, 1);
  assert.equal(report.config.mode, 'paced');
  assert.equal(report.config.intervalMs, 250);
  assert.equal(report.config.burst, undefined);
  assert.equal(report.peakInFlight, 1);
  assert.equal(report.stoppedOn429, true);
});

test('burst rejects unsafe spacing, excess size/count, and disabled rate-limit stop before requests', async () => {
  let calls = 0;
  const base = { endpoint: 'http://127.0.0.1/v1/speech', cases, users: 8,
    requests: 8, concurrency: 8, burst: true, request: async () => { calls++; return success(); } };
  for (const options of [
    { burstIntervalMs: 1999 }, { burstIntervalMs: 60001 }, { burstIntervalMs: 2000.5 },
    { stopOn429: false }, { concurrency: 9, users: 9 }, { requests: 101 }, { burst: 'yes' },
  ]) await assert.rejects(runSpeechLoad({ ...base, ...options }), /Burst|bounded/);
  assert.equal(calls, 0);
});

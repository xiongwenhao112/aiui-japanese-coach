import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createVerifiedSpeechServer } from '../speech-service/verified-server.mjs';
import { SPEECH_VALIDATION_VERSION } from '../modules/speech-validation.js';
import { readPcmWav } from '../modules/wav.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stats = (items) => {
  const values = items.map((item) => item.elapsedMs).sort((a, b) => a - b);
  return { count: values.length, p50Ms: values.length ? values[Math.ceil(values.length * .5) - 1] : null,
    p95Ms: values.length ? values[Math.ceil(values.length * .95) - 1] : null };
};
export function summarizeLoad(results) {
  const success = results.filter((item) => item.status === 200 && item.validated);
  return { requests: results.length, successful: success.length, errors: results.length - success.length,
    rateLimited: results.filter((item) => item.status === 429).length,
    statuses: Object.fromEntries([...new Set(results.map((item) => String(item.status)))].sort().map((status) =>
      [status, results.filter((item) => String(item.status) === status).length])),
    allLatency: stats(results), successfulLatency: stats(success),
    cache: Object.fromEntries(['hit', 'miss', 'shared'].map((key) => [key, stats(success.filter((item) => item.cache === key))])) };
}
export async function runSpeechLoad({ endpoint, cases, users = 4, requests = 20, concurrency = 2, intervalMs = 1000,
  timeoutMs = 35000, token = '', request = fetch, localFixture = false, stopOn429 = true,
  burst = false, burstIntervalMs = 2000 }) {
  const url = new URL(endpoint);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) ||
      url.username || url.password || url.search || url.hash) throw new Error('Use HTTPS or a local fixture URL');
  if (![users, requests, concurrency, intervalMs, timeoutMs].every(Number.isInteger) || users < 1 || users > 20 || requests < 1 || requests > 100 ||
      concurrency < 1 || concurrency > 8 || concurrency > users || intervalMs < (localFixture ? 0 : 250) || intervalMs > 60000 ||
      timeoutMs < 100 || timeoutMs > 60000 || !Array.isArray(cases) || cases.length < 1 || cases.length > 20) throw new Error('Invalid bounded load settings');
  if (typeof burst !== 'boolean' || !Number.isInteger(burstIntervalMs) || burstIntervalMs < 2000 || burstIntervalMs > 60000 ||
      (burst && !stopOn429)) throw new Error('Burst requires 2000..60000ms between batches and stop-on-429');
  if (localFixture && !['127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Fixture IP simulation is local only');
  if (!cases.every((item) => item && typeof item.text === 'string' && item.card && Buffer.byteLength(JSON.stringify(item)) <= 4096)) throw new Error('Invalid cases');
  const results = [], batch = randomUUID().replaceAll('-', '').slice(0, 12);
  let cursor = 0, stopped = false, nextSlot = Date.now();
  let inFlight = 0, peakInFlight = 0;
  const bursts = [];
  const started = Date.now();
  const perform = async (index) => {
      if (stopped) return;
      const user = index % users;
      const begin = Date.now();
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      let status = 0, cache = 'none', validated = false, error = null, retryAfter = null;
      try {
        const response = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/json',
          'X-Experience-Trace': `load-${batch}-${user}`, ...(token ? { 'X-Study-Token': token } : {}),
          ...(localFixture ? { 'X-Real-IP': `192.0.2.${user + 1}` } : {}) },
        body: JSON.stringify(cases[index % cases.length]), signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
        status = response.status;
        // Stop scheduling as soon as headers report a limit. Waiting for a
        // slow error response body must not launch further requests.
        if (status === 429 && stopOn429) stopped = true;
        cache = ['hit', 'miss', 'shared'].includes(response.headers.get('x-speech-cache')) ? response.headers.get('x-speech-cache') : 'none';
        retryAfter = response.headers.get('retry-after');
        const bytes = await response.arrayBuffer();
        if (status === 200) {
          try { readPcmWav(bytes); validated = response.headers.get('x-speech-validation') === String(SPEECH_VALIDATION_VERSION); }
          catch { error = 'invalid-audio'; }
        }
      } catch (failure) { error = ['AbortError', 'TimeoutError'].includes(failure.name) ? 'timeout' : 'network'; }
      finally { inFlight--; }
      results.push({ index, user: user + 1, status, cache, validated, elapsedMs: Date.now() - begin,
        ...(error ? { error } : {}), ...(retryAfter ? { retryAfter } : {}) });
  };
  if (burst) {
    while (!stopped && cursor < requests) {
      if (bursts.length) {
        // A completed batch is a barrier: no overlapping batches or accumulated
        // slots can create a catch-up spike after a slow response.
        await wait(burstIntervalMs);
        if (stopped) break;
      }
      const first = cursor;
      const count = Math.min(concurrency, requests - cursor);
      cursor += count;
      const batchResult = { batch: bursts.length + 1, firstIndex: first, size: count,
        startedAtMs: Date.now() - started };
      bursts.push(batchResult);
      await Promise.all(Array.from({ length: count }, (_, offset) => perform(first + offset)));
      batchResult.completedAtMs = Date.now() - started;
    }
  } else {
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (!stopped) {
        const index = cursor++;
        if (index >= requests) return;
        const slot = nextSlot;
        nextSlot += intervalMs;
        await wait(Math.max(0, slot - Date.now()));
        if (stopped) return;
        await perform(index);
      }
    }));
  }
  return { schema: 1, createdAt: new Date().toISOString(), source: localFixture ? 'local-controlled-upstream' : 'desktop-public-http',
    config: { users, requested: requests, concurrency, intervalMs, timeoutMs, uniqueCases: cases.length,
      mode: burst ? 'burst' : 'paced',
      ...(burst ? { burst: { maxBatchSize: concurrency, intervalMs: burstIntervalMs,
        spacing: 'after-previous-batch-completes', stopOn429: true } } : {}) },
    peakInFlight, ...(burst ? { bursts } : {}),
    elapsedMs: Date.now() - started, stoppedOn429: stopped, ...summarizeLoad(results), results,
    limits: ['Not physical glasses latency or recognition accuracy.', 'Public requests share the caller IP; no proxy headers or limiter bypass.',
      'Cache groups come from actual response headers; no cache was cleared. New jobs may incur provider costs.',
      'peakInFlight measures client requests through complete body consumption, not distinct server workers or real users.'] };
}
export async function runLocalSpeechLoad() {
  const folder = await mkdtemp(join(tmpdir(), 'aiui-load-'));
  const clips = new Map(); let ttsCalls = 0, asrCalls = 0;
  const wav = Buffer.alloc(44 + 3200);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(3200, 40);
  for (let index = 44; index < wav.length; index += 2) wav.writeInt16LE(100, index);
  const upstream = async (url, init) => {
    await wait(40);
    if (url.endsWith('/chat/completions')) {
      asrCalls++;
      const source = JSON.parse(init.body).messages[0].content[0].input_audio.data;
      return Response.json({ choices: [{ message: { content: clips.get(source) } }] });
    }
    if (init.method === 'POST') {
      ttsCalls++;
      const source = `https://fixture.oss-cn-beijing.aliyuncs.com/${ttsCalls}.wav`;
      clips.set(source, JSON.parse(init.body).input.text);
      return Response.json({ output: { audio: { url: source } } });
    }
    return new Response(wav);
  };
  const dictionary = { info: { edition: 'fixture' }, lookup: async () => [] };
  const server = await createVerifiedSpeechServer({ apiKey: 'fixture', cacheDirectory: folder, requestIntervalMs: 0,
    concurrency: 2, maxQueued: 4, maxPerOwner: 4, trustLocalProxy: true }, { request: upstream, dictionary, logger: () => {} });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}/v1/speech`;
  const cases = ['ほん', 'いす', 'りんご', 'つくえ', 'かばん', 'かぎ', 'くつ', 'とけい', 'はさみ', 'みず'].map((text) =>
    ({ text, card: { japanese: text, hiragana: text, dictionaryStatus: 'ai' } }));
  try {
    const cold = await runSpeechLoad({ endpoint, cases, users: 4, requests: 10, concurrency: 4, intervalMs: 0, localFixture: true });
    const warm = await runSpeechLoad({ endpoint, cases, users: 8, requests: 80, concurrency: 8, intervalMs: 0, localFixture: true });
    return { schema: 1, source: 'local-controlled-upstream', cold, warm, upstream: { ttsCalls, asrCalls },
      limitation: 'Synthetic 40ms upstream and fixture WAV. Does not establish provider, hardware or public multi-IP capacity.' };
  } finally {
    server.stopPreparation(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
    await rm(folder, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const get = (flag, fallback) => args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback;
  const local = args.includes('--local');
  const report = local ? await runLocalSpeechLoad() : await runSpeechLoad({ endpoint: get('--endpoint', 'https://os.modverify.cn/v1/speech'),
    cases: JSON.parse(await readFile(get('--cases'), 'utf8')), users: Number(get('--users', 4)), requests: Number(get('--requests', 20)),
    concurrency: Number(get('--concurrency', 2)), intervalMs: Number(get('--interval-ms', 1000)), token: process.env.SPEECH_CLIENT_TOKEN || '',
    burst: args.includes('--burst'), burstIntervalMs: Number(get('--burst-interval-ms', 2000)) });
  const output = resolve(get('--output', `output/load-${local ? 'local' : 'public'}.json`));
  await mkdir(dirname(output), { recursive: true }); await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ report: output, ...(local ? { cold: report.cold.successful, warm: report.warm.successful, upstream: report.upstream }
    : { ...summarizeLoad(report.results), peakInFlight: report.peakInFlight, mode: report.config.mode, stoppedOn429: report.stoppedOn429 }) }));
  if (local ? report.cold.errors || report.warm.errors : report.errors) process.exitCode = 1;
}

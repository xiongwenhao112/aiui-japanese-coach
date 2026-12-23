import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createVerifiedMetrics, parseExperienceBatch } from '../speech-service/verified-metrics.mjs';
import { evaluateMonitor, sampleMonitor } from '../speech-service/monitor.mjs';
import { runSpeechLoad, summarizeLoad } from '../tools/speech-load.mjs';
import { pcmWav } from './wav-fixture.mjs';
import { SPEECH_VALIDATION_VERSION } from '../modules/speech-validation.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('metrics are bounded, windowed and separate cache warm/cold latency', () => {
  let now = 0;
  const metrics = createVerifiedMetrics({ clock: () => now, windowMs: 100, maxRecords: 3 });
  for (const [status, cache, elapsedMs] of [[200, 'hit', 10], [200, 'miss', 1000], [200, 'hit', 30], [429, 'none', 1]]) metrics.speech({ status, cache, elapsedMs });
  let snapshot = metrics.snapshot();
  assert.equal(snapshot.retainedRecords, 3);
  assert.equal(snapshot.droppedRecords, 1);
  assert.equal(snapshot.speech.cache.hit.p50Ms, 30);
  assert.equal(snapshot.speech.cache.miss.p95Ms, 1000);
  assert.equal(snapshot.speech.cacheHitRate, .5);
  assert.equal(snapshot.counters.speechRequests, 4);
  now = 101;
  snapshot = metrics.snapshot();
  assert.equal(snapshot.speech.requests, 0);
  assert.equal(snapshot.counters.speechRequests, 4);
  assert.equal(snapshot.speech.latency.p95Ms, null);
});

test('experience dedupe and schema reject invalid identifiers, extra fields and mixed traces', () => {
  const event = { schema: 1, traceId: 'a', event: 'start', elapsedMs: 0 };
  assert(parseExperienceBatch(event));
  for (const invalid of [{ ...event, ip: 'private' }, { ...event, elapsedMs: -1 }, { ...event, phase: 'capturing' },
    { schema: 1, appVersion: '0.8.0', events: [event, { ...event, traceId: 'b' }] }]) assert.equal(parseExperienceBatch(invalid), null);
  const metrics = createVerifiedMetrics();
  assert(metrics.experience(event));
  assert.equal(metrics.experience(event), false);
  assert.equal(metrics.snapshot().experience.finishes, 0);
});

const healthy = () => ({ health: { ok: true, dictionaryConfigured: true }, metrics: { speech: { requests: 0, serverErrors: 0,
  rateLimited: 0, successfulLatency: { count: 0, p95Ms: null } }, queue: { queued: 0, maxQueued: 32 },
  dailyBudget: { available: true, used: 0, limit: 100 }, droppedRecords: 0 } });
test('monitor writes bounded state and firing/recovery transitions without repeated alert spam', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'aiui-monitor-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let state = healthy();
  const request = async (url) => Response.json(url.pathname === '/health' ? state.health : state.metrics);
  assert.equal((await sampleMonitor({ directory, request })).ok, true);
  state.metrics.dailyBudget.used = 80;
  assert.equal((await sampleMonitor({ directory, request })).transitions[0].name, 'daily-budget-high');
  assert.equal((await sampleMonitor({ directory, request })).transitions.length, 0);
  state = healthy();
  assert.equal((await sampleMonitor({ directory, request })).transitions[0].state, 'resolved');
  const history = JSON.parse(await readFile(join(directory, 'alerts.json')));
  assert.equal(history.length, 2);
  await assert.rejects(sampleMonitor({ baseUrl: 'https://public.example', directory, request }), /local HTTP/);
  const failure = await sampleMonitor({ directory, request: async () => { throw new Error('secret url'); } });
  assert.deepEqual(failure.alerts, ['service-unhealthy', 'metrics-unavailable']);
  assert(!String(await readFile(join(directory, 'status.json'))).includes('secret'));
});

test('monitor distinguishes capacity, upstream failure and insufficient latency samples', () => {
  const { health, metrics } = healthy();
  metrics.speech = { requests: 10, serverErrors: 2, rateLimited: 5, successfulLatency: { count: 10, p95Ms: 16000 } };
  metrics.queue.queued = 25;
  assert.deepEqual(evaluateMonitor(health, metrics), ['speech-error-rate-high', 'speech-latency-high', 'requests-rate-limited', 'queue-near-capacity']);
  metrics.speech.successfulLatency.count = 1;
  assert(!evaluateMonitor(health, metrics).includes('speech-latency-high'));
});

test('monitor CLI runs through a deployment symlink and writes real sampled status', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'aiui-monitor-symlink-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const { health, metrics } = healthy();
  const paths = [];
  const service = createServer((req, res) => {
    paths.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url === '/health' ? health : metrics));
  });
  service.listen(0, '127.0.0.1'); await once(service, 'listening');
  context.after(() => new Promise((done) => { service.closeAllConnections(); service.close(done); }));
  const link = join(root, 'current-monitor.mjs');
  await symlink(fileURLToPath(new URL('../speech-service/monitor.mjs', import.meta.url)), link);
  const child = spawn(process.execPath, [link], { cwd: root, env: { ...process.env,
    SPEECH_MONITOR_ORIGIN: `http://127.0.0.1:${service.address().port}`,
    SPEECH_MONITOR_DIR: join(root, 'state'), SPEECH_MONITOR_TOKEN: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (bytes) => { stdout += bytes; });
  child.stderr.on('data', (bytes) => { stderr += bytes; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, stderr);
  assert.deepEqual(paths.sort(), ['/health', '/internal/metrics']);
  assert.equal(JSON.parse(stdout).event, 'monitor');
  const status = JSON.parse(await readFile(join(root, 'state/status.json'), 'utf8'));
  assert.equal(status.ok, true);
  assert.equal(status.metrics.dailyBudget.limit, 100);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'state/alerts.json'), 'utf8')), []);
});

test('public load stops after 429 and does not forward fake IP, retry or store payloads', async () => {
  let calls = 0;
  const cases = [{ text: 'ほん', card: { japanese: '本', hiragana: 'ほん', dictionaryStatus: 'ai' } }];
  const report = await runSpeechLoad({ endpoint: 'https://example.com/v1/speech', cases, users: 2, concurrency: 1, requests: 10, intervalMs: 250,
    request: async (_url, init) => {
      assert.equal(init.headers['X-Real-IP'], undefined);
      calls++;
      return new Response('{}', { status: 429, headers: { 'Retry-After': '60' } });
    } });
  assert.equal(calls, 1);
  assert.equal(report.rateLimited, 1);
  assert.equal(report.stoppedOn429, true);
  assert(!JSON.stringify(report).includes('ほん'));
  await assert.rejects(runSpeechLoad({ endpoint: 'https://example.com', cases, localFixture: true }), /local only/);
});

test('load reports 200 invalid WAV as failure and only valid responses as cache hits', async () => {
  const report = await runSpeechLoad({ endpoint: 'http://127.0.0.1/v1/speech', cases: [{ text: 'ほん', card: {} }], users: 1,
    concurrency: 1, requests: 2, intervalMs: 0, localFixture: true,
    request: async () => new Response(pcmWav(), { headers: { 'X-Speech-Validation': String(SPEECH_VALIDATION_VERSION), 'X-Speech-Cache': 'hit' } }) });
  assert.equal(report.successful, 2);
  assert.equal(report.cache.hit.count, 2);
  const invalid = summarizeLoad([{ status: 200, cache: 'hit', elapsedMs: 1, validated: false }]);
  assert.equal(invalid.errors, 1);
  assert.equal(invalid.cache.hit.count, 0);
});

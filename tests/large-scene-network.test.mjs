import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { createLexiconResolver, validatedResolutions } from '../modules/lexicon-resolve.js';
import { createLearner } from '../modules/learner.js';
import { createModelTextRequest } from '../modules/model-stream.js';
import { parseObjects } from '../modules/recognition.js';
import { createServices } from '../modules/services.js';

// Deliberately synthetic names: this is protocol/capacity evidence, never image
// recognition accuracy, dictionary coverage, or production latency evidence.
const kana = [...'あいうえおかきくけこさしすせそたちつてと'];
const suffix = index => kana[Math.floor(index / kana.length)] + kana[index % kana.length];
const objects = Array.from({ length: 120 }, (_, i) => ({ japanese: `試験物${suffix(i)}`,
  reading: `しけんもの${suffix(i)}`, chinese: `测试物品${i}`, meaning: `fixture object ${i}`,
  visible: true, lookupNames: [], confidence: .98, x: i / 119 }));
const drafts = objects.map((item, i) => ({ ...item, id: `detected-${i}` }));
const rows = drafts.map((item, i) => ({ key: `${1000000 + i}:0:0`, japanese: item.japanese,
  reading: item.reading, romaji: 'fixture', posZh: '名词', pos: ['n'], glossZh: item.chinese,
  glossEn: item.meaning, audio: 'fixture.wav', common: true }));
const aiCards = drafts.map(item => ({ ...item, dictionaryStatus: 'ai', partOfSpeech: '名词' }));
const reply = items => ({ edition: 'fixture-120', results: items.map(item => ({
  id: item.id, status: 'hit', row: rows[Number(item.id.slice('detected-'.length))],
})) });
const settings = { endpoint: 'https://fixture.invalid/v1/resolve', timeoutMs: 8000 };
const flush = () => new Promise(resolve => setImmediate(resolve));
const evidence = { method: 'offline_fixture_tests', sourceState: 'resolver retains completed validated batches after transport failure', itemCount: 120,
  baselineReport: 'backend-baseline-0.8.34.json',
  realHttp: {}, deterministicClock: [], modelOutputs: [],
  limitations: ['Synthetic vocabulary, not image recognition or dictionary coverage evidence.',
    'Loopback HTTP timings are not production, Studio, or glasses network timings.',
    'Injected delays use a deterministic clock, not observed service latency.',
    'Local abort prevents subsequent dispatch; it cannot prove remote work stopped.'] };

function clock(t) {
  let current = 0, nextId = 0;
  const timers = new Map();
  t.mock.method(Date, 'now', () => current);
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    const id = ++nextId; timers.set(id, { at: current + delay, callback }); return id;
  });
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));
  return { now: () => current, pending: () => timers.size, async tick(ms) {
    const target = current + ms;
    for (;;) {
      const due = [...timers].filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      current = due[1].at; timers.delete(due[0]); due[1].callback(); await flush();
    }
    current = target; await flush();
  } };
}

async function startLocalLexicon(t) {
  const folder = await mkdtemp(join(tmpdir(), 'aiui-120-lexicon-'));
  const data = join(folder, 'lexicon.jsonl'), learned = join(folder, 'learned.jsonl');
  await writeFile(data, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  await writeFile(learned, '');
  const source = `import {Server} from 'node:http';const listen=Server.prototype.listen;
    Server.prototype.listen=function(...args){this.once('listening',()=>console.log(JSON.stringify({testPort:this.address().port})));
      return listen.apply(this,args);};await import(${JSON.stringify(new URL('../lexicon-service/server.mjs', import.meta.url).href)});`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', source], {
    env: { LEXICON_HOST: '127.0.0.1', LEXICON_PORT: '0', LEXICON_DATA: data, LEXICON_LEARNED: learned,
      LEXICON_EDITION: 'fixture-120', LEXICON_AUDIO: join(folder, 'audio'), LEXICON_NATIVE: join(folder, 'native') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited; }
    await rm(folder, { recursive: true, force: true });
  });
  // Drain diagnostics, but do not retain arbitrary process contents.
  child.stderr.resume();
  const port = await new Promise((resolve, reject) => {
    let pending = ''; const timer = setTimeout(() => reject(Error('Local fixture service did not start')), 3000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('exit', code => { clearTimeout(timer); reject(Error(`Local fixture service exited: ${code}`)); });
    child.stdout.on('data', chunk => {
      pending += chunk;
      for (;;) {
        const index = pending.indexOf('\n'); if (index < 0) break;
        const line = pending.slice(0, index); pending = pending.slice(index + 1);
        let event; try { event = JSON.parse(line); } catch { continue; }
        if (event.testPort) { clearTimeout(timer); resolve(event.testPort); }
      }
    });
  });
  return { base: `http://127.0.0.1:${port}`, learned };
}

test('120 distinct items traverse real local resolve and learn HTTP in twelve bounded serial batches each', async t => {
  const local = await startLocalLexicon(t), calls = [];
  let active = 0, peak = 0;
  const request = async (url, options) => {
    const path = new URL(url).pathname, count = JSON.parse(options.body).items.length;
    const bytes = Buffer.byteLength(options.body), started = performance.now();
    assert(count <= 10); assert(bytes <= 8192); active++; peak = Math.max(peak, active);
    try {
      // Only this test adapter rewrites the HTTPS fixture origin to loopback.
      const response = await fetch(local.base + path, options), body = await response.json();
      calls.push({ path, count, bytes, status: response.status, elapsedMs: performance.now() - started,
        accepted: body.accepted?.length });
      return { ok: response.ok, status: response.status, json: async () => body };
    } finally { active--; }
  };
  const startResolve = performance.now();
  const answer = await createLexiconResolver(settings, request).resolve(drafts);
  const resolveMs = performance.now() - startResolve;
  assert.equal(answer.results.length, 120); assert.equal(validatedResolutions(answer, drafts).size, 120);
  assert.deepEqual(answer.results.map(item => item.id), drafts.map(item => item.id));
  const learner = createLearner({ endpoint: 'https://fixture.invalid/v1/learn' }, request);
  t.after(() => learner.dispose());
  const startLearn = performance.now(); await learner.report(aiCards);
  const learnerMs = performance.now() - startLearn;
  const persisted = (await readFile(local.learned, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(persisted.length, 120); assert.equal(new Set(persisted.map(item => item.key)).size, 120);
  assert(persisted.every(item => item.confirmations === 1 && item.source === 'ai'));
  assert.equal(calls.length, 24); assert.equal(peak, 1);
  assert(calls.every(call => call.count === 10 && call.status === (call.path === '/v1/resolve' ? 200 : 202)));
  evidence.realHttp = { server: 'actual lexicon-service/server.mjs, loopback, temporary fixture data',
    tls: false, resolveMs, learnerMs, resolveBatches: 12, learnerBatches: 12,
    resolved: answer.results.length, validated: validatedResolutions(answer, drafts).size,
    persisted: persisted.length, peakRequestConcurrency: peak, calls };
});

test('120-item resolver shares its 8-second deadline across 100/500/800ms serial batches', async t => {
  for (const delayMs of [100, 500, 800]) await t.test(`${delayMs}ms per batch`, async t => {
    const time = clock(t), dispatches = []; let completed = 0, signal;
    const resolver = createLexiconResolver(settings, async (_url, options) => {
      dispatches.push(time.now()); signal = options.signal;
      const { items } = JSON.parse(options.body);
      await new Promise(resolve => setTimeout(resolve, delayMs));
      completed++; return { ok: true, json: async () => reply(items) };
    });
    const outcome = resolver.resolve(drafts).then(value => ({ value, settledAt: time.now() }),
      error => ({ error, settledAt: time.now() }));
    await flush(); await time.tick(8000); const result = await outcome;
    const completedAtDeadline = completed;
    if (delayMs < 800) { assert.equal(result.value.results.length, 120); assert.equal(result.settledAt, delayMs * 12); }
    else { assert.equal(result.error, undefined); assert.equal(result.value.results.length, 90);
      assert.equal(validatedResolutions(result.value,drafts).size,90);
      assert.equal(result.settledAt, 8000); assert.equal(dispatches.length, 10); }
    const requests = dispatches.length; await time.tick(20000); assert.equal(dispatches.length, requests);
    assert.equal(signal.aborted, true); assert.equal(time.pending(), 0);
    evidence.deterministicClock.push({ subject: 'resolve', delayMs, deadlineMs: 8000, dispatches,
      completedAtDeadline, settledAt: result.settledAt, returnedItems: result.value?.results.length || 0,
      outcome: result.value.results.length===120 ? 'complete' : '90 validated prior rows retained; 30 unresolved IDs use existing caller fallback',
      laterDispatches: 0 });
  });
});

test('120-item learner uses its actual 4-second report budget and does not silently restart timed-out batches', async t => {
  for (const delayMs of [100, 500, 800]) await t.test(`${delayMs}ms per batch`, async t => {
    const time = clock(t), dispatches = []; let completed = 0;
    const learner = createLearner({ endpoint: 'https://fixture.invalid/v1/learn' }, async (_url, options) => {
      dispatches.push(time.now()); assert.equal(JSON.parse(options.body).items.length, 10);
      await new Promise(resolve => setTimeout(resolve, delayMs)); completed++; return { ok: true };
    });
    let settledAt; const work = learner.report(aiCards).then(() => { settledAt = time.now(); });
    await flush(); await time.tick(4000); await work;
    assert.equal(settledAt, Math.min(1200 * (delayMs / 100), 4000));
    assert.equal(dispatches.length, delayMs === 100 ? 12 : delayMs === 500 ? 8 : 5);
    const completedAtDeadline = completed, requests = dispatches.length;
    await time.tick(20000); await learner.report(aiCards); assert.equal(dispatches.length, requests);
    learner.dispose(); assert.equal(time.pending(), 0);
    evidence.deterministicClock.push({ subject: 'learn', delayMs, deadlineMs: 4000, dispatches,
      completedAtDeadline, settledAt, dispatchedItems: requests * 10,
      neverDispatchedItems: 120 - requests * 10, automaticRetryRequests: 0,
      outcome: requests === 12 ? 'complete' : 'best effort resolves after timeout; remaining items not sent',
      note: 'The fake transport intentionally ignores abort; an in-flight request may complete at the deadline.' });
  });
});

test('real identify flow retains ninety completed hits at the resolve deadline and only verifies the thirty remaining drafts', async t => {
  const time = clock(t), originalModel = Object.getOwnPropertyDescriptor(globalThis, 'LanguageModel');
  const lookupNames = [], frames = []; let requests = 0, modelCalls = 0;
  globalThis.LanguageModel = { availability: async () => 'available', create: async () => ({
    async prompt() { modelCalls++; return modelCalls === 1 ? JSON.stringify({ objects }) : '{"choices":[]}'; },
    destroy() {},
  }) };
  t.after(() => { if (originalModel) Object.defineProperty(globalThis, 'LanguageModel', originalModel);
    else delete globalThis.LanguageModel; });
  t.mock.method(console, 'info', () => {});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), settings.endpoint, 'This fixture must not contact any other endpoint');
    requests++; const { items } = JSON.parse(options.body);
    await new Promise(resolve => setTimeout(resolve, 800));
    return { ok: true, json: async () => reply(items) };
  });
  const service = createServices({ lexiconEndpoint: settings.endpoint, resolveTimeoutMs: 8000,
    modelTimeoutMs: 45000, verificationTimeoutMs: 35000,
    dictionary: { info: { edition: 'fixture-120' }, async lookup(name) { lookupNames.push(name); return []; },
      stats: () => ({}), cancel() {}, clear() {} },
  }, { arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64') });
  t.after(() => service.dispose());
  const work = service.identify(new Blob(['offline fixture']), undefined, cards => frames.push(cards));
  await flush(); await time.tick(8000); const result = await work;
  assert.equal(requests, 10); assert.equal(result.length, 120);
  assert.equal(result.filter(card => card.dictionaryStatus === 'matched').length, 90);
  assert(frames.some(cards => cards.filter(card => card.dictionaryStatus === 'matched').length === 90));
  const completedNames = new Set(objects.slice(0, 90).flatMap(item => [item.japanese, item.reading]));
  assert(lookupNames.length > 0); assert(lookupNames.every(name => !completedNames.has(name)));
  assert.equal(new Set(result.map(card => card.id)).size, 120);
  evidence.identifyIntegration = { clock: 'deterministic', delayPerBatchMs: 800, resolveDeadlineMs: 8000,
    requests, finalCards: result.length, retainedDictionaryHits: 90, remainingDrafts: 30,
    completedHitsRepeatedDictionaryLookup: false, modelCalls,
    note: 'Actual services.identify with fixture model and dictionary; not host model quality or latency.' };
});

test('external cancellation of 120-item work prevents the next batch after a late ignored-abort response', async t => {
  for (const subject of ['resolve', 'learn']) await t.test(subject, async () => {
    const late = Promise.withResolvers(), controller = new AbortController(); let calls = 0, signal;
    const request = async (_url, options) => {
      calls++; signal = options.signal; const { items } = JSON.parse(options.body);
      if (calls === 4) await late.promise;
      return { ok: true, json: async () => reply(items) };
    };
    const client = subject === 'resolve' ? createLexiconResolver(settings, request)
      : createLearner({ endpoint: 'https://fixture.invalid/v1/learn' }, request);
    const work = subject === 'resolve' ? client.resolve(drafts, controller.signal) : client.report(aiCards);
    const settled = work.then(() => 'resolved', error => error.name);
    await flush(); assert.equal(calls, 4);
    if (subject === 'resolve') controller.abort(); else client.cancel();
    assert.equal(await settled, subject === 'resolve' ? 'AbortError' : 'resolved');
    assert.equal(signal.aborted, true); late.resolve(); await flush(); assert.equal(calls, 4);
    client.dispose?.();
    evidence.deterministicClock.push({ subject, scenario: 'cancel during fourth of twelve batches',
      requestsStarted: 4, laterDispatches: 0, remoteStopProven: false });
  });
});

function streamText(text, chunks = 997) {
  let index = 0, calls = 0, cancelled = 0, destroyed = 0;
  return { session: { promptStreaming() { calls++; return {
    async read() { const value = text.slice(index, index += chunks); return { value, done: index >= text.length }; },
    cancel() { cancelled++; },
  }; }, prompt() { throw Error('Must not make a fallback request'); }, destroy() { destroyed++; } },
  counts: () => ({ calls, cancelled, destroyed }) };
}

test('120-object model fixtures demonstrate compact capacity, field-length expansion, and the exact 64KiB UTF-8 boundary', async t => {
  const compact = JSON.stringify({ objects }), compactBytes = Buffer.byteLength(compact);
  assert(compactBytes < 65536);
  const short = streamText(compact);
  assert.equal(parseObjects(await createModelTextRequest(short.session, 'fixture').finished, { draft: true }).length, 120);
  evidence.modelOutputs.push({ fixture: '120 compact eight-field objects', bytes: compactBytes, objects: 120, outcome: 'accepted' });

  // Each field is within the current parser's individual length limits, yet
  // their aggregate output can exceed the model transport's byte guard.
  const expandedObjects = objects.map((item, i) => ({ ...item, japanese: '仮'.repeat(22) + suffix(i),
    reading: 'か'.repeat(38) + suffix(i), chinese: '测'.repeat(17) + String(i).padStart(3, '0'),
    meaning: 'synthetic object ' + 'a'.repeat(63),
    lookupNames: ['別'.repeat(22) + suffix(i), '代'.repeat(22) + suffix(i)] }));
  const expanded = JSON.stringify({ objects: expandedObjects }), expandedBytes = Buffer.byteLength(expanded);
  assert(expandedBytes > 65536); assert.equal(parseObjects(expanded, { draft: true }).length, 120);
  const large = streamText(expanded);
  await assert.rejects(createModelTextRequest(large.session, 'fixture').finished, { code: 'MODEL_OUTPUT_LIMIT' });
  assert.deepEqual(large.counts(), { calls: 1, cancelled: 1, destroyed: 1 });
  evidence.modelOutputs.push({ fixture: '120 parser-length-valid expanded eight-field objects',
    bytes: expandedBytes, objects: 120, outcome: 'MODEL_OUTPUT_LIMIT; no partial objects delivered' });

  for (const bytes of [65536, 65537]) for (const transport of ['stream', 'prompt']) {
    await t.test(`${transport} ${bytes} UTF-8 bytes`, async () => {
      const text = compact + ' '.repeat(bytes - compactBytes); assert.equal(Buffer.byteLength(text), bytes);
      let promptCalls = 0, destroyed = 0;
      const session = transport === 'stream' ? streamText(text).session : {
        async prompt() { promptCalls++; return text; }, destroy() { destroyed++; },
      };
      const task = createModelTextRequest(session, 'fixture');
      if (bytes === 65536) assert.equal(parseObjects(await task.finished, { draft: true }).length, 120);
      else await assert.rejects(task.finished, { code: 'MODEL_OUTPUT_LIMIT' });
      if (transport === 'prompt') { assert.equal(promptCalls, 1); assert.equal(destroyed, Number(bytes > 65536)); }
      evidence.modelOutputs.push({ fixture: '120 compact objects plus JSON whitespace', transport, bytes,
        outcome: bytes === 65536 ? 'accepted, 120 parsed objects' : 'MODEL_OUTPUT_LIMIT; no partial objects delivered' });
    });
  }
});

// Opt-in artifact writing keeps ordinary npm test read-only outside temp data.
after(async () => {
  if (!process.env.LARGE_SCENE_REPORT) return;
  const target = resolve(process.env.LARGE_SCENE_REPORT);
  await mkdir(resolve(target, '..'), { recursive: true });
  await writeFile(target, JSON.stringify(evidence, null, 2) + '\n');
});

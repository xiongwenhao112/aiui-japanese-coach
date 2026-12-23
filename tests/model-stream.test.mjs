import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createModelTextRequest } from '../modules/model-stream.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => Promise.withResolvers();

function clock(t) {
  let current = 0, nextId = 0;
  const timers = new Map();
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    const id = ++nextId;
    timers.set(id, { at: current + delay, callback });
    return id;
  });
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));
  return {
    now: () => current,
    pending: () => timers.size,
    async tick(ms) {
      const target = current + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        current = due[1].at;
        timers.delete(due[0]); due[1].callback();
        await flush();
      }
      current = target;
      await flush();
    },
  };
}

function observedSignal(t) {
  const controller = new AbortController(), listeners = new Set();
  const signal = controller.signal;
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  t.mock.method(signal, 'addEventListener', (type, callback) => {
    if (type === 'abort') listeners.add(callback);
    add(type, callback);
  });
  t.mock.method(signal, 'removeEventListener', (type, callback) => {
    if (type === 'abort') listeners.delete(callback);
    remove(type, callback);
  });
  return { controller, signal, listeners };
}

function streaming(read) {
  const counts = { stream: 0, prompt: 0, cancel: 0, destroy: 0 };
  const stream = { read, cancel() { counts.cancel++; } };
  const session = {
    promptStreaming() { counts.stream++; return stream; },
    prompt() { counts.prompt++; throw Error('Unexpected second model request'); },
    destroy() { counts.destroy++; },
  };
  return { session, stream, counts };
}

test('official polling stream reads sequentially, yields on empty chunks, and returns only complete exact text', async t => {
  const time = clock(t), { signal, listeners } = observedSignal(t);
  const events = [], reads = [];
  let active = 0, peak = 0;
  const results = [{ done: false }, { done: false, value: '{"objects":' },
    { done: false, value: '' }, { done: false, value: '[]}' }, { done: true }];
  const h = streaming(async () => {
    active++; peak = Math.max(peak, active); reads.push(time.now());
    await Promise.resolve(); active--; return results.shift();
  });
  const task = createModelTextRequest(h.session, 'photo-input', { now: time.now, signal, onTiming: event => events.push(event) });
  let settled = false; task.finished.then(() => { settled = true; });
  await flush();
  assert.deepEqual(reads, [0]); assert.equal(settled, false);
  await time.tick(19); assert.deepEqual(reads, [0]);
  await time.tick(1); assert.deepEqual(reads, [0, 20, 20]); assert.equal(settled, false);
  await time.tick(20);
  assert.equal(await task.finished, '{"objects":[]}');
  assert.equal(peak, 1);
  assert.deepEqual(events, [
    { event: 'first-content', elapsedMs: 20, chars: 11, chunks: 1 },
    { event: 'completed', elapsedMs: 40, chars: 14, chunks: 2 },
  ]);
  assert.deepEqual(h.counts, { stream: 1, prompt: 0, cancel: 0, destroy: 0 });
  assert.equal(time.pending(), 0); assert.equal(listeners.size, 0);
});

test('a done result may carry the last text and success keeps the session usable', async () => {
  const h = streaming(async () => ({ done: true, value: '完整' }));
  const task = createModelTextRequest(h.session, 'input');
  assert.equal(await task.finished, '完整');
  task.cancel();
  assert.deepEqual(h.counts, { stream: 1, prompt: 0, cancel: 0, destroy: 0 });
});

test('prompt fallback is used once only when the streaming interface is absent', async t => {
  const time = clock(t), { signal, listeners } = observedSignal(t);
  let calls = 0, destroyed = 0; const events = [];
  const input = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'x'.repeat(100000) } }] }];
  const task = createModelTextRequest({
    async prompt(actual) { assert.equal(actual, input); calls++; return ' complete \n'; },
    destroy() { destroyed++; },
  }, input, { now: time.now, signal, onTiming: event => events.push(event) });
  assert.equal(await task.finished, ' complete \n');
  assert.equal(calls, 1); assert.equal(destroyed, 0);
  assert.equal(time.pending(), 0); assert.equal(listeners.size, 0);
  assert.deepEqual(events.map(event => event.event), ['first-content', 'completed']);
});

test('stream construction and read errors fail once and never request prompt fallback', async t => {
  for (const stage of ['construction', 'read']) await t.test(stage, async t => {
    const time = clock(t), { signal, listeners } = observedSignal(t);
    const secretError = Error('PRIVATE BODY / TOKEN / URL'), events = [];
    const h = streaming(() => Promise.reject(secretError));
    if (stage === 'construction') h.session.promptStreaming = () => { h.counts.stream++; throw secretError; };
    const task = createModelTextRequest(h.session, 'PRIVATE PHOTO', { now: time.now, signal, onTiming: event => events.push(event) });
    await assert.rejects(task.finished, error => error === secretError);
    assert.equal(h.counts.stream, 1); assert.equal(h.counts.prompt, 0); assert.equal(h.counts.destroy, 1);
    assert.equal(h.counts.cancel, stage === 'read' ? 1 : 0);
    assert.deepEqual(events, [{ event: 'fail', elapsedMs: 0, chars: 0, chunks: 0, reason: 'model-error' }]);
    assert.equal(time.pending(), 0); assert.equal(listeners.size, 0);
  });
});

test('a rejected undefined value still fails instead of completing with partial text', async () => {
  let reads = 0;
  const h = streaming(() => ++reads === 1 ? Promise.resolve({ done: false, value: 'partial' }) : Promise.reject());
  await assert.rejects(createModelTextRequest(h.session, '').finished, { code: 'MODEL_REQUEST_FAILED' });
  assert.equal(h.counts.destroy, 1); assert.equal(h.counts.prompt, 0);
});

test('timeout immediately rejects a hanging read, discards partial text, and cleans timers/listeners', async t => {
  const time = clock(t), { signal, listeners } = observedSignal(t), late = deferred(), events = [];
  let reads = 0;
  const h = streaming(() => ++reads === 1 ? Promise.resolve({ done: false, value: 'partial' }) : late.promise);
  const task = createModelTextRequest(h.session, '', { timeoutMs: 45, now: time.now, signal, onTiming: event => events.push(event) });
  const rejected = assert.rejects(task.finished, { code: 'MODEL_TIMEOUT' });
  await flush(); assert.equal(reads, 2);
  await time.tick(45); await rejected;
  assert.deepEqual(events, [
    { event: 'first-content', elapsedMs: 0, chars: 7, chunks: 1 },
    { event: 'timeout', elapsedMs: 45, chars: 7, chunks: 1, reason: 'timeout' },
  ]);
  assert.deepEqual(h.counts, { stream: 1, prompt: 0, cancel: 1, destroy: 1 });
  assert.equal(time.pending(), 0); assert.equal(listeners.size, 0);
  late.resolve({ done: true, value: 'late' }); await flush();
  assert.equal(events.length, 2); assert.equal(reads, 2);
});

test('already aborted signal starts no model call and emits only the fixed cancellation reason', async t => {
  const time = clock(t), { controller, signal, listeners } = observedSignal(t), events = [];
  controller.abort('PRIVATE CANCELLATION REASON');
  const h = streaming(() => { throw Error('Must not read'); });
  const task = createModelTextRequest(h.session, '', { now: time.now, signal, onTiming: event => events.push(event) });
  await assert.rejects(task.finished, { name: 'AbortError', code: 'MODEL_CANCELLED' });
  assert.equal(h.counts.stream, 0); assert.equal(h.counts.prompt, 0);
  assert.equal(time.pending(), 0); assert.equal(listeners.size, 0);
  assert.deepEqual(events, [{ event: 'fail', elapsedMs: 0, chars: 0, chunks: 0, reason: 'cancelled' }]);
});

test('external abort settles a hanging read immediately; explicit cancel is idempotent and late rejection is consumed', async t => {
  const time = clock(t), { controller, signal, listeners } = observedSignal(t), late = deferred(), events = [];
  const h = streaming(() => late.promise);
  const task = createModelTextRequest(h.session, '', { now: time.now, signal, onTiming: event => events.push(event) });
  const rejected = assert.rejects(task.finished, { name: 'AbortError' });
  await flush(); controller.abort('PRIVATE'); task.cancel(); await rejected;
  assert.deepEqual(h.counts, { stream: 1, prompt: 0, cancel: 1, destroy: 1 });
  assert.equal(time.pending(), 0); assert.equal(listeners.size, 0);
  late.reject(Error('late host failure')); await flush();
  assert.equal(events.length, 1); assert.equal(events[0].reason, 'cancelled');
});

test('explicit cancel settles hanging prompt fallback without depending on host destroy completion', async t => {
  const time = clock(t), { signal, listeners } = observedSignal(t), late = deferred();
  let calls = 0, destroyed = 0;
  const task = createModelTextRequest({
    prompt() { calls++; return late.promise; },
    destroy() { destroyed++; throw Error('Host cleanup failure'); },
  }, '', { now: time.now, signal });
  const rejected = assert.rejects(task.finished, { name: 'AbortError' });
  await flush(); task.cancel(); await rejected;
  assert.equal(calls, 1); assert.equal(destroyed, 1);
  assert.equal(time.pending(), 0); assert.equal(listeners.size, 0);
  late.resolve('late answer'); await flush();
});

test('cancel during empty-chunk polling clears both the deadline and poll timer', async t => {
  const time = clock(t), { signal, listeners } = observedSignal(t);
  let reads = 0;
  const h = streaming(async () => { reads++; return { done: false }; });
  const task = createModelTextRequest(h.session, '', { now: time.now, signal });
  const rejected = assert.rejects(task.finished, { name: 'AbortError' });
  await flush(); assert.equal(time.pending(), 2);
  task.cancel(); await rejected; await flush();
  assert.equal(time.pending(), 0); assert.equal(listeners.size, 0);
  await time.tick(50000); assert.equal(reads, 1);
});

test('UTF-8 limit counts Japanese bytes and surrogate pairs split across chunks', async t => {
  await t.test('Japanese crosses byte limit even below character limit', async () => {
    const chunks = ['あ', 'い']; const events = [];
    const h = streaming(async () => ({ done: false, value: chunks.shift() }));
    await assert.rejects(createModelTextRequest(h.session, '', { maxOutputBytes: 5, onTiming: event => events.push(event) }).finished,
      { code: 'MODEL_OUTPUT_LIMIT' });
    assert.equal(events.at(-1).reason, 'output-limit'); assert.equal(h.counts.cancel, 1);
  });
  await t.test('split surrogate pair is exactly four bytes', async () => {
    const results = [{ done: false, value: '\ud83d' }, { done: true, value: '\ude00' }];
    const h = streaming(async () => results.shift());
    assert.equal(await createModelTextRequest(h.session, '', { maxOutputBytes: 4 }).finished, '😀');
  });
  await t.test('unpaired surrogate is three replacement bytes', async () => {
    const h = streaming(async () => ({ done: true, value: '\ud83d' }));
    await assert.rejects(createModelTextRequest(h.session, '', { maxOutputBytes: 2 }).finished, { code: 'MODEL_OUTPUT_LIMIT' });
  });
});

test('hard 64 KiB limit accepts its boundary and rejects larger streaming or fallback output', async t => {
  await t.test('exact boundary', async () => {
    const value = 'a'.repeat(65536), h = streaming(async () => ({ done: true, value }));
    assert.equal(await createModelTextRequest(h.session, '').finished, value);
  });
  await t.test('stream cannot raise hard limit', async () => {
    const results = [{ done: false, value: 'a'.repeat(65536) }, { done: true, value: 'b' }];
    const h = streaming(async () => results.shift());
    await assert.rejects(createModelTextRequest(h.session, '', { maxOutputBytes: 1000000 }).finished, { code: 'MODEL_OUTPUT_LIMIT' });
  });
  await t.test('prompt fallback has same UTF-8 cap', async () => {
    let destroyed = 0;
    const task = createModelTextRequest({ prompt: async () => 'あ'.repeat(22000), destroy() { destroyed++; } }, '');
    await assert.rejects(task.finished, { code: 'MODEL_OUTPUT_LIMIT' }); assert.equal(destroyed, 1);
  });
});

test('invalid stream results fail without returning partial output or using fallback', async t => {
  for (const invalid of [null, {}, { done: 'true' }, { done: true, value: 4 }]) await t.test(JSON.stringify(invalid), async () => {
    const results = [{ done: false, value: 'partial' }, invalid];
    const h = streaming(async () => results.shift());
    await assert.rejects(createModelTextRequest(h.session, '').finished, { code: 'MODEL_OUTPUT_FORMAT' });
    assert.equal(h.counts.prompt, 0); assert.equal(h.counts.destroy, 1);
  });
});

test('timing consumer exceptions cannot change success or expose input in diagnostic fields', async () => {
  const h = streaming(async () => ({ done: true, value: 'answer' }));
  const events = [];
  assert.equal(await createModelTextRequest(h.session, 'PRIVATE INPUT', {
    onTiming(event) { events.push(event); throw Error('Diagnostic sink failure'); },
  }).finished, 'answer');
  assert.deepEqual(events.map(event => Object.keys(event).sort()),
    [['chars', 'chunks', 'elapsedMs', 'event'], ['chars', 'chunks', 'elapsedMs', 'event']]);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServices } from '../modules/services.js';

// Exercises the real identify() path (vision -> resolve -> cards) so declaration
// and publishing mistakes surface here instead of on the glasses.

const row = (japanese, reading, glossZh, glossEn, entryId) => ({
  key: `${entryId}:0:0`, japanese, reading, romaji: 'x', posZh: '名词', pos: ['n'],
  glossZh, glossEn, audio: `aa/${'a'.repeat(40)}.wav`, common: true,
});

function harness({ resolveResults }) {
  const prompts = [];
  globalThis.LanguageModel = {
    availability: async () => 'available',
    create: async () => ({
      prompt: async (input) => {
        prompts.push(input);
        return JSON.stringify({ objects: [
          { japanese: '机', reading: 'つくえ', chinese: '桌子', meaning: 'desk', visible: true, lookupNames: [], confidence: 0.98, x: 0.4 },
          { japanese: '窓', reading: 'まど', chinese: '窗户', meaning: 'window', visible: true, lookupNames: [], confidence: 0.97, x: 0.1 },
        ] });
      },
      destroy() {},
    }),
  };
  const fetchCalls = [];
  globalThis.fetch = async (url, options = {}) => {
    fetchCalls.push({ url: String(url), method: options.method || 'GET' });
    if (String(url).includes('/v1/resolve')) {
      return { ok: true, status: 200, async json() { return { edition: '2026-10-18', results: resolveResults }; } };
    }
    return { ok: false, status: 404, async json() { return {}; }, async arrayBuffer() { return new ArrayBuffer(0); } };
  };
  const services = createServices({
    dictionary: { info: { edition: '2026-10-18' }, lookup: async () => [], stats: () => ({}), cancel() {}, clear() {} },
    lexiconEndpoint: 'https://example.test/v1/resolve',
    modelTimeoutMs: 2000, verificationTimeoutMs: 2000, resolveTimeoutMs: 2000,
  }, { arrayBufferToBase64: (bytes) => Buffer.from(bytes).toString('base64') });
  return { services, prompts, fetchCalls };
}

test('a decisive resolve turns the photo into matched cards in one pass', async () => {
  const { services, prompts, fetchCalls } = harness({
    resolveResults: [
      { id: 'detected-0', status: 'hit', row: row('机', 'つくえ', '桌子', 'desk', '1000001') },
      { id: 'detected-1', status: 'hit', row: row('窓', 'まど', '窗户', 'window', '1000002') },
    ],
  });
  const cards = await services.identify(new Blob(['photo']), () => {}, () => {});
  assert.equal(cards.length, 2);
  assert.deepEqual(cards.map((card) => card.japanese).sort(), ['机', '窓'].sort());
  assert.ok(cards.every((card) => card.dictionaryStatus === 'matched'));
  assert.deepEqual(Object.fromEntries(cards.map((card) => [card.japanese, card.reading])), { 机: 'つくえ', 窓: 'まど' });
  // One vision prompt only: the deterministic pass replaced the model selection.
  assert.equal(prompts.length, 1);
  assert.ok(fetchCalls.some((call) => call.url.includes('/v1/resolve')));
  services.dispose();
});

test('an unresolvable object falls back to the model selection path', async () => {
  const { services, prompts } = harness({
    resolveResults: [{ id: 'detected-0', status: 'miss' }, { id: 'detected-1', status: 'miss' }],
  });
  const cards = await services.identify(new Blob(['photo']), () => {}, () => {});
  assert.equal(cards.length, 2);
  // resolve + dictionary lookup + one selection prompt per pass
  assert.ok(prompts.length >= 2);
  services.dispose();
});

const flush = () => new Promise(resolve => setImmediate(resolve));
const windowObject = { japanese: '窓', reading: 'まど', chinese: '窗户', meaning: 'window',
  visible: true, lookupNames: [], confidence: .98, x: .2 };

// Keep the polling read pending until explicitly released, including after
// cancellation: this models a bridge that ignores cleanup and answers late.
function streamingHarness(t, { resolveResults, lookup = async () => [] } = {}) {
  const sessions = [], frames = [], calls = { resolver: 0, lookup: 0, fallback: 0 };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'LanguageModel');
  globalThis.LanguageModel = { availability: async () => 'available', create: async () => {
    const active = { closed: false, busy: false, destroys: 0, requests: [],
      promptStreaming(input) {
        assert.equal(this.closed, false, 'a request must use its own live session');
        assert.equal(this.busy, false, 'one session may have only one active request');
        this.busy = true;
        const readers = [];
        const request = { input, cancels: 0,
          read() { const reader = Promise.withResolvers(); readers.push(reader); return reader.promise; },
          cancel() { this.cancels++; },
          deliver(result) {
            assert(readers.length, 'the helper must be waiting for the next read');
            if (result.done) active.busy = false;
            readers.shift().resolve(result);
          },
        };
        this.requests.push(request); return request;
      },
      prompt() { calls.fallback++; throw Error('Unexpected non-streaming fallback'); },
      destroy() { this.closed = true; this.destroys++; },
    };
    sessions.push(active); return active;
  } };
  t.after(() => { if (original) Object.defineProperty(globalThis, 'LanguageModel', original); else delete globalThis.LanguageModel; });
  t.mock.method(console, 'info', () => {});
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(String(url), 'https://example.test/v1/resolve', 'offline test blocks every other endpoint');
    calls.resolver++;
    return Response.json({ edition: 'test', results: resolveResults || [
      { id: 'detected-0', status: 'hit', row: row('窓', 'まど', '窗户', 'window', '1000002') },
    ] });
  });
  const service = createServices({ lexiconEndpoint: 'https://example.test/v1/resolve',
    dictionary: { info: { edition: 'test' }, lookup: async (...args) => { calls.lookup++; return lookup(...args); },
      stats: () => ({}), cancel() {}, clear() {} },
    modelTimeoutMs: 2000, verificationTimeoutMs: 2000, resolveTimeoutMs: 2000,
  }, { arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64') });
  t.after(() => service.dispose());
  return { service, sessions, calls, frames,
    start: () => service.identify(new Blob(['offline image fixture']), undefined, cards => frames.push(cards)) };
}

test('streaming identify waits for end-of-stream before parsing a complete JSON object or calling the dictionary', async t => {
  const h = streamingHarness(t);
  const work = h.start(); await flush();
  const stream = h.sessions[0].requests[0];
  stream.deliver({ done: false, value: JSON.stringify({ objects: [windowObject] }) }); await flush();
  assert.equal(h.calls.resolver, 0);
  assert.equal(h.calls.lookup, 0);
  assert.equal(h.frames.length, 0, 'even syntactically complete text is not a completed model response yet');
  stream.deliver({ done: true });
  const cards = await work;
  assert.equal(h.calls.resolver, 1);
  assert.equal(h.calls.fallback, 0);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].dictionaryStatus, 'matched');
  assert.equal(cards[0].japanese, '窓');
  assert(h.sessions[0].closed);
});

test('cancelling identify settles immediately and late streamed chunks cannot publish into or cancel a newer session', async t => {
  const h = streamingHarness(t);
  let cancelled = false;
  const old = h.start().then(() => assert.fail('Cancelled recognition must reject'), error => {
    assert.equal(error.name, 'Cancelled'); cancelled = true;
  });
  await flush();
  const oldSession = h.sessions[0], oldStream = oldSession.requests[0];
  oldStream.deliver({ done: false, value: '{"objects":[' }); await flush();
  h.service.cancelRecognition();
  const current = h.start(); await flush();
  assert.equal(cancelled, true, 'cancellation must not wait for the hanging read or its timeout');
  assert.equal(oldStream.cancels, 1);
  const newSession = h.sessions[1], newStream = newSession.requests[0];
  assert.equal(newSession.closed, false);
  oldStream.deliver({ done: true, value: JSON.stringify(windowObject) + ']}' }); await flush();
  assert.equal(h.calls.resolver, 0);
  assert.equal(h.frames.length, 0);
  assert.equal(newSession.closed, false);
  assert.equal(newStream.cancels, 0);
  newStream.deliver({ done: true, value: JSON.stringify({ objects: [windowObject] }) });
  const cards = await current; await old;
  assert.equal(cards.length, 1);
  assert.equal(h.calls.resolver, 1);
  assert.equal(h.calls.fallback, 0);
});

test('successful streaming vision is released before independent text selection returns the selected dictionary identity', async t => {
  const candidate = { key: '1000003:0:0', entryId: '1000003', sense: 0, japanese: '器', reading: 'うつわ',
    gloss: 'container; vessel', pos: ['n'], fields: [] };
  const h = streamingHarness(t, { resolveResults: [{ id: 'detected-0', status: 'miss' }], lookup: async () => [candidate] });
  const work = h.start(); await flush();
  const active = h.sessions[0];
  active.requests[0].deliver({ done: true, value: JSON.stringify({ objects: [
    { ...windowObject, japanese: '器', reading: 'うつわ', chinese: '容器', meaning: 'vessel', confidence: .85 },
  ] }) });
  await flush();
  assert.equal(h.sessions.length, 2, 'selection has an independent text-only history');
  assert.equal(active.requests.length, 1);
  assert.equal(active.closed, true);
  const textSession = h.sessions[1];
  assert.equal(typeof textSession.requests[0].input, 'string');
  assert.match(textSession.requests[0].input, /1000003:0:0/);
  textSession.requests[0].deliver({ done: true, value: JSON.stringify({ choices: [
    { objectId: 'detected-0', source: 'dictionary', candidateKey: candidate.key, chinese: '容器', confidence: .95 },
  ] }) });
  const cards = await work;
  assert.equal(cards.length, 1);
  assert.equal(cards[0].dictionaryStatus, 'matched');
  assert.equal(cards[0].dictionaryCandidate, candidate.key);
  assert(active.closed && textSession.closed);
  assert.equal(h.calls.fallback, 0);
});

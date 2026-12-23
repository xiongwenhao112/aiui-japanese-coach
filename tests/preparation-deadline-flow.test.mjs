import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServices } from '../modules/services.js';
import { WORDS } from '../modules/words.js';
import { pcmWav } from './wav-fixture.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function harness(t) {
  const original = globalThis.LanguageModel;
  const vision = Promise.withResolvers(), resolution = Promise.withResolvers(), entered = Promise.withResolvers();
  const words = WORDS.slice(0, 7);
  const objects = words.map((word, index) => ({ japanese: word.japanese, reading: word.reading,
    chinese: word.chinese, meaning: word.id, visible: true, lookupNames: [], confidence: 0.98, x: index / 7 }));
  const row = (word, index) => ({ key: `${1000000 + index}:0:0`, japanese: word.japanese, reading: word.reading,
    romaji: word.romaji, glossZh: word.chinese, glossEn: word.id, posZh: '名词', pos: ['n'], audio: '' });
  const results = words.map((word, index) => index < 6
    ? { id: `detected-${index}`, status: 'hit', row: row(word, index) }
    : { id: `detected-${index}`, status: 'ambiguous', candidates: [row(word, index),
      { ...row(word, index), key: `${2000000 + index}:0:0`, glossZh: '另一种含义', glossEn: 'another meaning' }] });
  let modelCalls = 0, audioCalls = 0, destroyed = 0;
  const metrics = [], frames = [];
  globalThis.LanguageModel = { availability: async () => 'available', create: async () => ({
    prompt: () => { modelCalls++; return modelCalls === 1 ? vision.promise : JSON.stringify({ choices: [{ objectId: 'detected-6', source: 'unresolved', candidateKey: null }] }); }, destroy() { destroyed++; },
  }) };
  t.after(() => { if (original === undefined) delete globalThis.LanguageModel; else globalThis.LanguageModel = original; });
  const wav = pcmWav(Array(24000).fill(500));
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).endsWith('/v1/resolve')) return resolution.promise;
    if (String(url).includes('/v1/audio?')) { audioCalls++; return new Response(wav, { headers: { 'Content-Type': 'audio/wav' } }); }
    throw new Error(`Unexpected network request in offline test: ${url}`);
  });
  const service = createServices({
    dictionary: { info: { edition: 'test' }, lookup: async () => [], stats: () => ({}), cancel() {}, clear() {} },
    speechProvider: 'server', speechEndpoint: 'https://example.test/v1/speech',
    audioEndpoint: 'https://example.test/v1/audio', lexiconEndpoint: 'https://example.test/v1/resolve',
    modelTimeoutMs: 1000, verificationTimeoutMs: 1000, resolveTimeoutMs: 1000,
    preparationTimeoutMs: 30, sceneTimeoutMs: 250, visionStageTimeoutMs: 150, postVisionTimeoutMs: 200,
    wordPreparationTimeoutMs: 100, preparationConcurrency: 2, onExperienceMetric: event => metrics.push(event),
  }, { arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64') });
  t.after(() => service.dispose());
  return { service, entered, metrics, frames,
    start: () => service.prepareScene(new Blob(['photo']), undefined, cards => frames.push(cards), entered.resolve),
    releaseVision: () => vision.resolve(JSON.stringify({ objects })),
    releaseResolution: () => resolution.resolve(Response.json({ apiVersion: 1, edition: 'test', results })),
    counts: () => ({ modelCalls, audioCalls, destroyed }),
  };
}

test('real services keeps a late resolve alive after card entry, yielding six ready hits while the completed uncertain object is skipped', async (t) => {
  const h = harness(t); const work = h.start();
  await flush(); h.releaseVision();
  const first = await h.entered.promise;
  assert.equal(first.length, 7);
  assert(first.every(card => card.dictionaryStatus === 'pending'));
  assert.equal(h.metrics.filter(event => event.event === 'finish').length, 0);
  assert.equal(h.counts().destroyed, 1);
  h.releaseResolution();
  const final = await work;
  assert.equal(final.length, 6);
  assert.equal(final.filter(card => card.dictionaryStatus === 'matched' && card.loadState === 'ready').length, 6);
  assert.equal(final.filter(card => card.needsChoose).length, 0);
  assert(final.every(card => card.dictionaryStatus === 'matched'));
  assert.equal(h.counts().modelCalls, 2);
  assert.equal(h.counts().audioCalls, 6);
  const finish = h.metrics.filter(event => event.event === 'finish');
  assert.equal(finish.length, 1);
  assert.equal(finish[0].ready, 6);
});

test('real services cancels the retained scene owner after entry and ignores a bridge response arriving afterward', async (t) => {
  const h = harness(t); const work = h.start();
  const rejection = assert.rejects(work, { name: 'AbortError' });
  await flush(); h.releaseVision(); await h.entered.promise;
  h.service.cancelScenePreparation(); await rejection;
  const count = h.frames.length;
  h.releaseResolution(); await flush(); await flush();
  assert.equal(h.frames.length, count);
  assert.equal(h.counts().audioCalls, 0);
  assert.equal(h.metrics.filter(event => event.event === 'finish').length, 1);
  assert(h.counts().destroyed >= 1);
});

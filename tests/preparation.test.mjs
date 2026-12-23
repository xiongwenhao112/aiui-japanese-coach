import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareScene, boundedPreparation } from '../modules/preparation.js';
import { createServices } from '../modules/services.js';
import config from '../config.js';
import { WORDS } from '../modules/words.js';
import { pcmWav } from './wav-fixture.mjs';
import { partOfSpeech } from '../modules/part-of-speech.js';
import { realDictionary } from './dictionary-fixture.mjs';
import { verifyLearningCards } from '../modules/dictionary-learning.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const card = (i) => ({ ...WORDS[i], dictionaryStatus: 'matched' });

test('gateway preparation admits two jobs, with bounded concurrency and failure isolation', async () => {
  const first = Promise.withResolvers();
  let active = 0, maximum = 0;
  const calls = [];
  const work = prepareScene({ concurrency: 2, identify: async () => [card(0), card(1), card(2)],
    prepareAudio: async (item) => {
      calls.push(item.id); maximum = Math.max(maximum, ++active);
      try { if (item.id === card(0).id) await first.promise; }
      finally { active--; }
    } });
  await flush();
  assert.equal(calls.length, 3, 'a blocked first word must not block all later jobs');
  assert.equal(maximum, 2);
  first.resolve();
  assert((await work).every((item) => item.loadState === 'ready'));
});

test('server lexical invalidation survives late recognized snapshots of the same candidate', async () => {
  const recognition = Promise.withResolvers();
  const old = card(0);
  const work = prepareScene({
    identify: async (_phase, publish) => { publish([old]); await recognition.promise; return [old]; },
    prepareAudio: async () => {
      throw Object.assign(new Error('词条需要重新核对'), { card: { ...old,
        dictionaryStatus: 'uncertain', verificationIssue: 'dictionary-version',
        recognitionReading: old.reading, reading: '待核对', pronunciationNote: '词条需要重新核对' } });
    },
  });
  await flush(); recognition.resolve();
  const result = await work;
  assert.equal(result[0].dictionaryStatus, 'uncertain');
  assert.equal(result[0].loadIssue, 'word');
  assert.equal(result[0].loadState, 'failed');
});

test('gateway rejects stale dictionary identity without keeping it audio-retryable', async (t) => {
  let cleared = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 422 }));
  const service = createServices({ ...config, speechProvider: 'server', speechEndpoint: 'https://speech.example/v1/speech',
    dictionary: { invalidate() { cleared++; } } });
  t.after(() => service.dispose());
  await assert.rejects(service.retryCard(card(0)), (error) => {
    assert.equal(error.code, 'WORD_MISMATCH');
    assert.equal(error.card.dictionaryStatus, 'uncertain');
    assert.equal(error.card.recognitionReading, card(0).reading);
    return true;
  });
  assert.equal(cleared, 1);
});

test('audio starts before lexical work finishes; scene returns only after every queued word settles', async () => {
  const recognition = Promise.withResolvers(), firstAudio = Promise.withResolvers();
  const calls = [], frames = [];
  let settled = false;
  const work = prepareScene({
    identify: async (phase, publish) => {
      publish([card(0), { ...card(1), dictionaryStatus: 'pending' }]);
      return recognition.promise;
    },
    prepareAudio: async (item) => { calls.push(item.id); if (item.id === card(0).id) await firstAudio.promise; },
    onCards: (cards) => frames.push(cards),
  }).then((result) => { settled = true; return result; });
  await flush();
  assert.deepEqual(calls, [card(0).id]);
  firstAudio.resolve(); await flush();
  assert.equal(settled, false);
  assert.equal(frames.at(-1).filter((item) => item.loadState === 'ready').length, 1);
  recognition.resolve([card(0), card(1)]);
  const result = await work;
  assert.deepEqual(calls, [card(0).id, card(1).id]);
  assert(result.every((item) => item.loadState === 'ready'));
});

test('one stalled clip times out and later cards still load, with no successful count for failed words', async () => {
  const result = await prepareScene({ identify: async () => [card(0), card(1), { ...card(2), dictionaryStatus: 'uncertain' }],
    prepareAudio: (item) => item.id === card(0).id ? new Promise(() => {}) : Promise.resolve(), itemTimeoutMs: 15 });
  assert.deepEqual(result.map((item) => item.loadState), ['failed', 'ready', 'failed']);
  assert.match(result[0].loadError, /超时/);
  assert.match(result[2].loadError, /词条/);
});

test('whole-scene deadline preserves partial cards and ignores late provider/recognition results', async () => {
  const audio = Promise.withResolvers(), recognition = Promise.withResolvers();
  let publish, cancelled = 0;
  const frames = [];
  const result = await prepareScene({ timeoutMs: 15,
    identify: async (phase, update) => { publish = update; update([card(0), card(1)]); return recognition.promise; },
    prepareAudio: () => audio.promise, cancelIdentify() { cancelled++; }, onCards: (cards) => frames.push(cards) });
  assert.equal(result.length, 2);
  assert(result.every((item) => item.loadState === 'failed'));
  const count = frames.length;
  publish([card(2)]); audio.resolve(); recognition.resolve([card(2)]); await flush();
  assert.equal(frames.length, count);
  assert.equal(cancelled, 1);
});

test('entry deadline exposes drafts while late lexical hits and audio finish within the original hard bound', async () => {
  const recognition = Promise.withResolvers(), entered = Promise.withResolvers();
  const draft = { ...card(0), dictionaryStatus: 'pending', reading: '待核对' };
  let publish, cancelled = 0, settled = false, audioCalls = 0;
  const work = prepareScene({ timeoutMs: 200, entryTimeoutMs: 10, preparationTimeoutMs: 150,
    identify: async (_phase, update) => { publish = update; update([draft]); return recognition.promise; },
    prepareAudio: async () => { audioCalls++; }, cancelIdentify() { cancelled++; },
    onEnter: entered.resolve,
  }).then((cards) => { settled = true; return cards; });
  const shown = await entered.promise;
  assert.equal(shown[0].dictionaryStatus, 'pending');
  assert.equal(shown[0].loadState, 'pending');
  assert.equal(cancelled, 0);
  assert.equal(settled, false);
  publish([card(0)]);
  recognition.resolve([card(0)]);
  const result = await work;
  assert.equal(result[0].dictionaryStatus, 'matched');
  assert.equal(result[0].loadState, 'ready');
  assert.equal(audioCalls, 1);
  assert.equal(cancelled, 1);
});

test('entry does not renew the hard deadline and late results cannot update after bounded cleanup', async () => {
  const recognition = Promise.withResolvers(), entered = Promise.withResolvers();
  const audio = Promise.withResolvers(), frames = [];
  let publish, cancelled = 0;
  const work = prepareScene({ timeoutMs: 40, entryTimeoutMs: 5, preparationTimeoutMs: 200,
    itemTimeoutMs: 200, identify: async (_phase, update) => { publish = update; update([card(0)]); return recognition.promise; },
    prepareAudio: () => audio.promise, cancelIdentify() { cancelled++; }, onEnter: entered.resolve,
    onCards: (cards) => frames.push(cards),
  });
  await entered.promise;
  const result = await work;
  assert.equal(result[0].dictionaryStatus, 'matched');
  assert.equal(result[0].loadState, 'failed');
  const count = frames.length;
  publish([card(1)]); audio.resolve(); recognition.resolve([card(1)]); await flush();
  assert.equal(frames.length, count);
  assert.equal(cancelled, 1);
});

test('partial lexical publication keeps previously visible drafts and hits in place after entry', async () => {
  const recognition = Promise.withResolvers(), entered = Promise.withResolvers(), frames = [];
  const pending = { ...card(1), dictionaryStatus: 'pending', reading: '待核对' };
  let publish;
  const work = prepareScene({ timeoutMs: 200, entryTimeoutMs: 5,
    identify: async (_phase, update) => { publish = update; update([card(0), pending]); return recognition.promise; },
    prepareAudio: async () => {}, onEnter: entered.resolve, onCards: (cards) => frames.push(cards),
  });
  await entered.promise;
  publish([card(0)]);
  assert.deepEqual(frames.at(-1).map((item) => item.id), [card(0).id, pending.id]);
  recognition.resolve([card(0), card(1)]);
  assert.equal((await work).length, 2);
});

test('cancellation after entry closes all work and suppresses late callbacks', async () => {
  const controller = new AbortController(), recognition = Promise.withResolvers(), entered = Promise.withResolvers();
  const frames = []; let publish, cancelled = 0;
  const work = prepareScene({ signal: controller.signal, timeoutMs: 200, entryTimeoutMs: 5,
    identify: async (_phase, update) => { publish = update; update([card(0)]); return recognition.promise; },
    prepareAudio: async () => {}, cancelIdentify() { cancelled++; }, onEnter: entered.resolve,
    onCards: (cards) => frames.push(cards),
  });
  const rejection = assert.rejects(work, { name: 'AbortError' });
  await entered.promise; controller.abort(); await rejection;
  const count = frames.length; publish([card(1)]); recognition.resolve([card(1)]); await flush();
  assert.equal(frames.length, count);
  assert.equal(cancelled, 1);
});

test('cancel stops the queue and even an already-aborted operation settles without starting work', async () => {
  const controller = new AbortController();
  let calls = 0;
  const work = prepareScene({ signal: controller.signal, identify: async () => [card(0), card(1)],
    prepareAudio: () => { calls++; return new Promise(() => {}); } });
  const rejection = assert.rejects(work, { name: 'AbortError' });
  await flush(); controller.abort(); await rejection; await flush();
  assert.equal(calls, 1);
  await assert.rejects(boundedPreparation(() => { calls++; }, controller.signal, 10, '超时'), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('preloaded Japanese-only audio plays from memory; visual romaji/hint edits never request another clip', async (t) => {
  const payloads = [], phases = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/chat/completions')) return Response.json({ choices: [{ message: { content: 'りんご。' } }] });
    if (options.method === 'POST') { payloads.push(JSON.parse(options.body));
      return Response.json({ output: { audio: { url: 'https://test.oss-cn-beijing.aliyuncs.com/apple.wav' } } }); }
    return new Response(pcmWav([1, 2, 3]));
  });
  const previous = globalThis.AudioPlayer;
  globalThis.AudioPlayer = class {
    onEnded(fn) { this.ended = fn; } onError() {} setBuffer() {}
    play() { queueMicrotask(() => this.ended()); } destroy() {}
  };
  t.after(() => { if (previous) globalThis.AudioPlayer = previous; else delete globalThis.AudioPlayer; });
  const service = createServices({ ...config, bailianSpeech: { apiKey: 'test-key', requestIntervalMs: 0 } });
  t.after(() => service.dispose());
  const apple = { japanese: '林檎', reading: 'りんご', dictionaryStatus: 'matched', romaji: 'ringo' };
  await service.prepareAudio(apple);
  await service.listen(apple, (phase) => phases.push(phase));
  await service.listen({ ...apple, romaji: 'visual text', chinesePronunciation: 'ignored' });
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].input.language_type, 'Japanese');
  assert.deepEqual(phases, ['playing']);
});

test('audio-only retry never reads the photo, dictionary or vision model', async (t) => {
  let lookup = 0;
  const service = createServices({ ...config, pronunciationClips: { 'ほん': pcmWav([1]) },
    dictionary: { lookup() { lookup++; throw Error('Unexpected lookup'); } } });
  t.after(() => service.dispose());
  const result = await service.retryCard({ ...card(0), loadState: 'failed' });
  assert.equal(result.loadState, 'ready');
  assert.equal(lookup, 0);
});

test('part of speech follows the selected dictionary sense and never guesses an unknown tag', async () => {
  const dictionary = realDictionary();
  const [book] = await verifyLearningCards([card(0)], dictionary, () => { throw Error('Unexpected AI'); });
  assert.equal(book.partOfSpeech, '名词');
  assert(book.dictionaryPos.includes('n'));
  assert.equal(partOfSpeech(['adj-na']), 'な形容词');
  assert.equal(partOfSpeech(['n', 'n']), '名词');
  assert.equal(partOfSpeech(['unknown-future-tag']), '待核对');
});

test('an overall retry timeout preserves the already-confirmed word for an audio-only retry', async (t) => {
  t.mock.method(globalThis, 'fetch', () => new Promise(() => {}));
  const service = createServices({ ...config, retryPreparationTimeoutMs: 15, wordPreparationTimeoutMs: 100,
    bailianSpeech: { apiKey: 'test-key', requestIntervalMs: 0 } });
  t.after(() => service.dispose());
  const apple = { ...card(19), loadState: 'failed' };
  await assert.rejects(service.retryCard(apple), (error) => {
    assert.match(error.message, /加载超时/);
    assert.equal(error.card.id, apple.id);
    assert.equal(error.card.dictionaryStatus, 'matched');
    return true;
  });
});

test('a corrected reading cannot inherit an in-flight clip from the old reading', async () => {
  const first = Promise.withResolvers(), recognition = Promise.withResolvers();
  const calls = [];
  let update;
  const old = card(0), corrected = { ...old, reading: 'べつ', dictionaryCandidate: 'different-sense' };
  const operation = prepareScene({
    identify: async (phase, publish) => { update = publish; publish([old]); return recognition.promise; },
    prepareAudio: async (item) => { calls.push(item.reading); if (item.reading === old.reading) await first.promise; },
  });
  await flush(); update([corrected]); recognition.resolve([corrected]); first.resolve();
  const result = await operation;
  assert.deepEqual(calls, [old.reading, corrected.reading]);
  assert.equal(result[0].reading, corrected.reading);
  assert.equal(result[0].loadState, 'ready');
});

test('a slow network word cannot strand a later bundled word or a cached word at the scene deadline', async (t) => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', () => { requests++; return new Promise(() => {}); });
  const service = createServices({ ...config, pronunciationClips: { 'ほん': pcmWav([1]) },
    bailianSpeech: { apiKey: 'test-key', requestIntervalMs: 0 } });
  t.after(() => service.dispose());
  const online = { id:'online', japanese:'林檎', reading:'りんご', dictionaryStatus:'matched' };
  const book = { ...card(0), id:'book' };
  const result = await prepareScene({ identify:async () => [online, book],
    prepareAudio:service.prepareAudio, isAudioReady:service.isAudioReady, canPrepareLocally:service.canPrepareLocally,
    timeoutMs:40, itemTimeoutMs:100 });
  assert.equal(requests,1);
  assert.deepEqual(result.map(item=>item.loadState),['failed','ready']);
  assert.equal(service.isAudioReady(book),true);
  let synthesized = 0;
  const cached = await prepareScene({ identify:async () => [book], isAudioReady:service.isAudioReady,
    prepareAudio:async () => { synthesized++; } });
  assert.equal(cached[0].loadState,'ready');
  assert.equal(synthesized,0);
});

test('deadline distinguishes unattempted audio from failed audio and an unconfirmed word', async () => {
  const result = await prepareScene({ identify:async () => [card(0),card(1),{...card(2),dictionaryStatus:'uncertain'}],
    prepareAudio:()=>new Promise(()=>{}), timeoutMs:15, itemTimeoutMs:100 });
  assert.deepEqual(result.map(item=>item.loadIssue),['audio','deferred','word']);
  assert.match(result[1].loadError,/尚未准备/);
});

test('large-scene preloading reserves photo-order slots while preserving every pending word', async () => {
  const all=Array.from({length:120},(_,i)=>({...card(i),id:`large-${i}`,japanese:`物${i}`,reading:'もの'}));
  const draft=all.map((item,i)=>i<20?{...item,dictionaryStatus:'pending'}:item);
  const calls=[];
  const result=await prepareScene({identify:async(_phase,update)=>{update(draft);await flush();return all;},
    prepareAudio:async(item)=>{calls.push(item.id);},concurrency:2});
  assert.equal(result.length,120);
  assert.deepEqual(calls,all.slice(0,20).map(item=>item.id));
  assert(result.slice(0,20).every(item=>item.loadState==='ready'));
  assert(result.slice(20).every(item=>item.loadIssue==='deferred'));
});

test('a cached card outside the preload window stays ready without starting any extra audio job', async () => {
  const all=Array.from({length:120},(_,i)=>({...card(i),id:`large-${i}`,japanese:`物${i}`,reading:'もの'}));
  const ready=new Set([all[119].id]),calls=[];
  const result=await prepareScene({identify:async()=>all,preloadLimit:2,isAudioReady:item=>ready.has(item.id),
    prepareAudio:async(item)=>{calls.push(item.id);ready.add(item.id);},concurrency:2});
  assert.equal(result.length,120);
  assert.deepEqual(calls,all.slice(0,2).map(item=>item.id));
  assert.equal(result[119].loadState,'ready');
  assert.equal(result[118].loadIssue,'deferred');
});

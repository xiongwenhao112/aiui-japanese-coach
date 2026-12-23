import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServices } from '../modules/services.js';
import { createBundledDictionary } from '../modules/dictionary-assets.js';

// Real identify + bundled full JMdict; only vision/HTTP transport are controlled.
// No paid model, production network, audio, or private photograph is used.
const flush = () => new Promise(resolve => setImmediate(resolve));
const object = (patch = {}) => ({ japanese: 'ティッシュ', reading: 'てぃっしゅ', chinese: '纸巾', meaning: 'tissue paper',
  visible: true, confidence: .95, lookupNames: [], x: .2, ...patch });
const lexiconRow = (candidate, chinese) => ({ key: candidate.key, japanese: candidate.japanese, reading: candidate.reading,
  pos: candidate.pos, fields: candidate.fields, glossEn: candidate.gloss, glossZh: chinese, common: candidate.common,
  audio: '', romaji: '', posZh: '名词' });
const row = (patch = {}) => ({ key: '1000001:0:0', japanese: '器', reading: 'うつわ', pos: ['n'], fields: [],
  glossEn: 'container; vessel', glossZh: '容器', common: false, audio: '', ...patch });
const container = () => object({ japanese: '器', reading: 'うつわ', chinese: '容器', meaning: 'vessel', confidence: .85 });
const choice = (item, patch = {}) => ({ objectId: item.objectId, source: 'dictionary', candidateKey: item.candidates[0].key,
  chinese: item.chinese, confidence: .95, ...patch });
const itemsIn = input => {
  const prompt = typeof input === 'string' ? input : input[0].content.find(part => part.type === 'text').text;
  return JSON.parse(prompt.slice(prompt.lastIndexOf('如下：\n') + 4));
};

function harness(t, { objects, results, lookup, select, verificationTimeoutMs = 1000 }) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'LanguageModel');
  const sessions = [], prompts = [], lookups = [], frames = [];
  const dictionary = createBundledDictionary();
  let visionReturned = false;
  globalThis.LanguageModel = { availability: async () => 'available', create: async () => {
    const session = { inputs: [], destroyed: false, async prompt(input) {
      assert.equal(this.destroyed, false);
      prompts.push(input); this.inputs.push(input);
      if (!visionReturned) { visionReturned = true; return JSON.stringify({ objects }); }
      const answer = await (select ? select(itemsIn(input), input) : Promise.reject(new Error('Unexpected selection request')));
      return typeof answer === 'string' ? answer : JSON.stringify(answer);
    }, destroy() { this.destroyed = true; } };
    sessions.push(session); return session;
  } };
  t.after(() => original ? Object.defineProperty(globalThis, 'LanguageModel', original) : delete globalThis.LanguageModel);
  t.mock.method(console, 'info', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://example.test/v1/resolve', 'all external calls are blocked');
    const request = JSON.parse(options.body);
    return Response.json({ edition: dictionary.info.edition, results: typeof results === 'function' ? results(request.items) : results });
  });
  const services = createServices({ lexiconEndpoint: 'https://example.test/v1/resolve',
    modelTimeoutMs: 1000, verificationTimeoutMs, resolveTimeoutMs: 1000,
    dictionary: { info: dictionary.info, stats: () => dictionary.stats(), clear: () => dictionary.clear(), cancel() {},
      lookup: async (...args) => { lookups.push(args); return lookup ? lookup(...args) : dictionary.lookup(...args); } },
  }, { arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64') });
  t.after(() => services.dispose());
  return { services, sessions, prompts, lookups, frames,
    start: () => services.identify(new Blob(['original offline photo'], { type: 'image/png' }), undefined, cards => frames.push(cards)) };
}

test('real JMdict verifies device tissue paper/computer keyboard singles without a second model call or 1/1 choice', async t => {
  const dictionary = createBundledDictionary();
  const objects = [object(), object({ japanese: 'キーボード', reading: 'きーぼーど', chinese: '键盘', meaning: 'computer keyboard', x: .8 })];
  const candidates = await Promise.all(objects.map(item => dictionary.lookup(item.japanese, item.reading, 48)));
  assert.deepEqual(candidates.map(items => items.length), [1, 1]);
  const h = harness(t, { objects, results: candidates.map((items, index) => ({ id: `detected-${index}`, status: 'ambiguous',
    candidates: [lexiconRow(items[0], objects[index].chinese)] })) });
  const cards = await h.start();
  assert.deepEqual(cards.map(card => card.dictionaryCandidate), ['1079090:0:0', '1040910:0:0']);
  assert.deepEqual(cards.map(card => card.reading), ['てぃっしゅ', 'きーぼーど']);
  assert(cards.every(card => card.dictionaryStatus === 'matched' && !card.needsChoose && !card.chooseCandidates));
  assert.equal(h.lookups.length, 2, 'the resolver singleton is rechecked against the full dictionary');
  assert.equal(h.prompts.length, 1, 'known-word verification uses no redundant model call');
  assert(h.frames.every(cards => cards.every(card => !card.needsChoose)));
});

test('a non-reviewed singleton uses full candidates and the independent text session for actual model selection', async t => {
  const h = harness(t, { objects: [container()], results: [{ id: 'detected-0', status: 'ambiguous', candidates: [row()] }],
    select: items => {
      assert(items[0].candidates.length > 0);
      assert(items[0].candidates.every(candidate => candidate.key !== '1000001:0:0'), 'lookup replaces the resolver fixture with actual dictionary identities');
      return { choices: [choice(items[0])] };
    } });
  const [card] = await h.start();
  assert.equal(card.dictionaryStatus, 'matched'); assert.equal(card.needsChoose, undefined);
  assert.notEqual(card.dictionaryCandidate, '1000001:0:0');
  assert.equal(h.prompts.length, 2); assert.equal(h.sessions.length, 2);
  assert(h.sessions[0].inputs[0][0].content.some(part => part.type === 'image_url' && part.image_url.url ===
    `data:image/png;base64,${Buffer.from('original offline photo').toString('base64')}`));
  assert.equal(h.sessions[0].inputs.length, 1);
  assert.equal(h.sessions[0].destroyed, true);
  assert.equal(typeof h.sessions[1].inputs[0], 'string', 'selection has no photo or visual history');
});

test('conflicting meaning or reading cannot make a resolver singleton an automatic hit', async t => {
  for (const objects of [[object({ japanese: 'キーボード', reading: 'きーぼーど', chinese: '键盘', meaning: 'apple' })],
    [object({ japanese: '器', reading: 'さら', chinese: '容器', meaning: 'vessel' })]]) {
    await t.test(objects[0].meaning + '/' + objects[0].reading, async t => {
      const h = harness(t, { objects, results: [{ id: 'detected-0', status: 'ambiguous', candidates: [row()] }],
        select: items => ({ choices: [choice(items[0], { source: 'unresolved', candidateKey: null })] }) });
      const [card] = await h.start();
      assert.notEqual(card.dictionaryStatus, 'matched'); assert.equal(card.reading, '待核对');
      assert(!card.needsChoose); assert.equal(h.prompts.length, 2);
    });
  }
});

test('a model cannot select a resolver-only key or another object id instead of its full-lookup candidate', async t => {
  for (const invalid of [{ candidateKey: '1000001:0:0' }, { objectId: 'foreign-object' }]) {
    await t.test(Object.keys(invalid)[0], async t => {
      const h = harness(t, { objects: [container()], results: [{ id: 'detected-0', status: 'ambiguous', candidates: [row()] }],
        select: items => ({ choices: [choice(items[0], invalid)] }) });
      const [card] = await h.start();
      assert.notEqual(card.dictionaryStatus, 'matched'); assert.equal(card.reading, '待核对'); assert(!card.needsChoose);
    });
  }
});

test('selection failure preserves a retryable singleton without automatic retries or a choice flag', async t => {
  for (const kind of ['request', 'format', 'timeout']) await t.test(kind, async t => {
    const h = harness(t, { objects: [container()], results: [{ id: 'detected-0', status: 'ambiguous', candidates: [row()] }],
      verificationTimeoutMs: 15, select: () => {
        if (kind === 'request') throw new Error('controlled network failure');
        if (kind === 'format') return '{"choices":[';
        return new Promise(() => {});
      } });
    const [card] = await h.start();
    assert.equal(card.verificationIssue, kind); assert.equal(card.reading, '待核对');
    assert(!card.needsChoose); assert.equal(h.prompts.length, 2);
  });
});

test('full dictionary failure leaves a singleton pending instead of treating an unavailable dictionary as AI permission', async t => {
  const h = harness(t, { objects: [object()], results: [{ id: 'detected-0', status: 'ambiguous', candidates: [row()] }],
    lookup: async () => { throw Object.assign(new Error('在线查词超时，点选重试，无需重拍。'), { name: 'DictionaryUnavailable' }); } });
  const [card] = await h.start();
  assert.equal(card.dictionaryStatus, 'uncertain'); assert.equal(card.verificationIssue, 'dictionary-network');
  assert.equal(card.reading, '待核对'); assert(!card.needsChoose); assert.equal(h.prompts.length, 1);
});

test('mixed hit and unresolved candidates retain every object and photo order while full lookup is slow', async t => {
  const waiting = Promise.withResolvers(), entered = Promise.withResolvers();
  const dictionary = createBundledDictionary();
  const tissue = (await dictionary.lookup('ティッシュ', 'てぃっしゅ', 48))[0];
  const objects = [object({ japanese: '窓', reading: 'まど', chinese: '窗户', meaning: 'window', x: .8 }),
    object({ japanese: '箸', reading: 'はし', chinese: '筷子', meaning: 'chopsticks', x: .1 }), object({ x: .4 })];
  const h = harness(t, { objects, results: [
    { id: 'detected-0', status: 'hit', row: row({ key: '1000002:0:0', japanese: '窓', reading: 'まど', glossZh: '窗户', glossEn: 'window' }) },
    { id: 'detected-1', status: 'ambiguous', candidates: [
      row({ key: '1000003:0:0', japanese: '箸', reading: 'はし', glossZh: '筷子', glossEn: 'chopsticks' }),
      row({ key: '1000004:0:0', japanese: '橋', reading: 'はし', glossZh: '桥', glossEn: 'bridge' })] },
    { id: 'detected-2', status: 'ambiguous', candidates: [lexiconRow(tissue, '纸巾')] },
  ], lookup: async (...args) => { entered.resolve(); await waiting.promise; return dictionary.lookup(...args); },
    select: items => ({ choices: items.map(item => choice(item, { candidateKey: item.candidates.find(c => /chopsticks/.test(c.gloss)).key })) }) });
  const work = h.start(); await entered.promise;
  const partial = h.frames.at(-1);
  assert.deepEqual(partial.map(card => card.id), ['detected-1', 'detected-2', 'detected-0']);
  assert.equal(partial[0].dictionaryStatus, 'pending'); assert.equal(partial[1].dictionaryStatus, 'pending');
  assert.equal(partial[2].dictionaryStatus, 'matched');
  waiting.resolve(); const cards = await work;
  assert.deepEqual(cards.map(card => card.id), ['detected-1', 'detected-2', 'detected-0']);
  assert.equal(cards[0].dictionaryStatus, 'matched');
  assert(cards.every(card => !card.needsChoose && !card.chooseCandidates));
  assert.equal(cards[1].dictionaryCandidate, tissue.key);
  assert(h.frames.every(frame => frame.length === 3 && frame.map(card => card.id).join() === 'detected-1,detected-2,detected-0'));
  assert(h.frames.every(frame => !frame.find(card => card.id === 'detected-2').needsChoose));
  for (const frame of h.frames.slice(1)) {
    assert.equal(frame[0].needsChoose, undefined);
    assert.equal(frame[2].dictionaryCandidate, '1000002:0:0');
  }
});

test('cancelled singleton selection rejects promptly and a late model answer cannot publish', async t => {
  const waiting = Promise.withResolvers(), entered = Promise.withResolvers();
  let lateChoice;
  const h = harness(t, { objects: [container()], results: [{ id: 'detected-0', status: 'ambiguous', candidates: [row()] }],
    select: items => { lateChoice = choice(items[0]); entered.resolve(); return waiting.promise; } });
  const work = h.start(); await entered.promise;
  const rejection = assert.rejects(work, { name: 'Cancelled' });
  h.services.cancelRecognition(); await rejection;
  const frames = h.frames.length;
  waiting.resolve({ choices: [lateChoice] }); await flush(); await flush();
  assert.equal(h.frames.length, frames); assert(h.sessions.every(session => session.destroyed));
});

test('a full-lookup result arriving after cancellation cannot publish or authorize the singleton', async t => {
  const waiting = Promise.withResolvers(), entered = Promise.withResolvers();
  const dictionary = createBundledDictionary(), candidates = await dictionary.lookup('ティッシュ', 'てぃっしゅ', 48);
  const h = harness(t, { objects: [object()], results: [{ id: 'detected-0', status: 'ambiguous', candidates: [lexiconRow(candidates[0], '纸巾')] }],
    lookup: () => { entered.resolve(); return waiting.promise; } });
  const work = h.start(); const rejection = assert.rejects(work, { name: 'Cancelled' });
  await entered.promise; h.services.cancelRecognition(); const frames = h.frames.length;
  waiting.resolve(candidates); await rejection; await flush();
  assert.equal(h.frames.length, frames); assert.equal(h.prompts.length, 1);
  assert(h.frames.every(frame => frame.every(card => !card.needsChoose && card.dictionaryStatus !== 'matched')));
});

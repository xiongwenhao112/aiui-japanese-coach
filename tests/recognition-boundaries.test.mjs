import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseObjects } from '../modules/recognition.js';
import { cardFromRow, validLexiconRow, validatedResolutions } from '../modules/lexicon-resolve.js';
import { verifyLearningCards } from '../modules/dictionary-learning.js';
import { createServices } from '../modules/services.js';
import { prepareScene } from '../modules/preparation.js';

const draft = (patch = {}) => ({ id: 'detected-0', japanese: '窓', reading: 'まど', chinese: '窗户', meaning: 'window',
  visible: true, confidence: .98, lookupNames: [], x: .2, ...patch });
const row = (patch = {}) => ({ key: '1000001:0:0', japanese: '窓', reading: 'まど', romaji: 'mado',
  glossZh: '窗户', glossEn: 'window', pos: ['n'], posZh: '名词', ...patch });
const answer = results => ({ edition: 'test', results });
const hit = (value = row(), id = 'detected-0') => ({ id, status: 'hit', row: value });
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness(t, { objects = [draft()], results = [hit()], select, lookup } = {}) {
  let prompts = 0;
  const frames = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(String(url), 'https://example.test/v1/resolve');
    return { ok: true, json: async () => answer(results) };
  });
  const original = globalThis.LanguageModel;
  globalThis.LanguageModel = { availability: async () => 'available', create: async () => ({
    prompt: async () => (++prompts === 1 ? JSON.stringify({ objects }) : select ? select() : JSON.stringify({ choices: [] })), destroy() {},
  }) };
  t.after(() => { if (original === undefined) delete globalThis.LanguageModel; else globalThis.LanguageModel = original; });
  const service = createServices({ lexiconEndpoint: 'https://example.test/v1/resolve',
    dictionary: { info: { edition: 'test' }, lookup: lookup || (async () => []), cancel() {}, clear() {}, stats: () => ({}) },
    resolveTimeoutMs: 1000, modelTimeoutMs: 1000, verificationTimeoutMs: 1000,
  }, { arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64') });
  t.after(() => service.dispose());
  return { service, frames, prompts: () => prompts,
    run: () => service.identify(new Blob(['synthetic test']), undefined, cards => frames.push(cards)) };
}

test('recognition requires a true boolean visibility and a finite numeric confidence without changing the lower bound', () => {
  for (const visible of [undefined, null, false, 0, 1, 'true', 'false']) {
    assert.deepEqual(parseObjects({ objects: [draft({ visible })] }, { draft: true }), [], String(visible));
  }
  for (const confidence of [undefined, null, '0.98', NaN, Infinity, -.1, .699, 1.01]) {
    assert.deepEqual(parseObjects({ objects: [draft({ confidence })] }, { draft: true }), [], String(confidence));
  }
  for (const confidence of [.7, .8, .9, 1]) {
    assert.equal(parseObjects({ objects: [draft({ confidence })] }, { draft: true }).length, 1);
  }
});

test('resolver rejects malformed, learned and internally conflicting row identities', () => {
  assert.equal(validLexiconRow(row()), true);
  for (const patch of [{ key: '' }, { key: 'learned:synthetic' }, { key: '1:-1:0' },
    { key: '9007199254740992:0:0' }, { entryId: '999' }, { readingIndex: 1 }, { sense: 1 },
    { pos: ['v5r'] }, { pos: null }, { reading: 'wrong' }, { reading: '' }, { glossZh: '' },
    { glossEn: '' }, { source: 'ai' }]) assert.equal(validLexiconRow(row(patch)), false, JSON.stringify(patch));
  assert.equal(validLexiconRow(row({ entryId: '1000001', readingIndex: 0, sense: 0 })), true);
});

test('resolver hit requires the same reading but accepts the existing confidence boundary', () => {
  assert.equal(validatedResolutions(answer([hit()]), [draft({ confidence: .7 })]).size, 1);
  assert.equal(validatedResolutions(answer([hit()]), [draft({ reading: 'マド' })]).size, 1);
  assert.equal(validatedResolutions(answer([hit()]), [draft({ reading: 'ほん' })]).size, 0);
  assert.equal(validatedResolutions(answer([hit()]), [draft({ reading: '' })]).size, 0);
  assert.equal(validatedResolutions(answer([hit()]), [draft({ visible: false })]).size, 0);
});

test('duplicate resolver object ids are rejected independently and missing editions cannot authorize cards', () => {
  const drafts = [draft(), draft({ id: 'detected-1' })];
  const value = answer([hit(), hit(row({ key: '1000002:0:0' })), hit(row(), 'detected-1')]);
  const accepted = validatedResolutions(value, drafts);
  assert.equal(accepted.has('detected-0'), false);
  assert.equal(accepted.has('detected-1'), true);
  assert.equal(validatedResolutions({ ...value, edition: '' }, drafts).size, 0);
  assert.equal(validatedResolutions({ ...value, results: [null] }, drafts).size, 0);
});

test('ambiguous options need bounded unique dictionary identities before user confirmation', () => {
  const value = { id: 'detected-0', status: 'ambiguous', candidates: [row(), row({ key: '1000002:0:0' })] };
  assert.equal(validatedResolutions(answer([value]), [draft()]).size, 1);
  for (const candidates of [[row(), row()], [row({ key: 'learned:x' })], [null], 'bad', []]) {
    assert.equal(validatedResolutions(answer([{ ...value, candidates }]), [draft()]).size, 0);
  }
});

test('card pronunciation and grammar derive from the chosen reading and tags, not inconsistent redundant fields', () => {
  const card = cardFromRow(row({ romaji: 'incorrect', posZh: '动词' }), draft(), 'test');
  assert.equal(card.romaji, 'mado');
  assert.equal(card.partOfSpeech, '名词');
});

test('an invalid resolver row falls back while a valid sibling keeps its one-pass result', async t => {
  const objects = [draft(), draft({ japanese: '本', reading: 'ほん', chinese: '书', meaning: 'book', x: .8 })];
  const h = harness(t, { objects, results: [hit(), hit(row({ key: 'learned:x', japanese: '本', reading: 'ほん' }), 'detected-1')] });
  const cards = await h.run();
  assert.equal(cards.find(card => card.id === 'detected-0').dictionaryStatus, 'matched');
  assert.notEqual(cards.find(card => card.id === 'detected-1').dictionaryStatus, 'matched');
  assert.equal(h.prompts(), 2, 'Only the rejected sibling goes to model selection');
});

test('a rejected visible field never reaches resolver or a second model request', async t => {
  const h = harness(t, { objects: [draft({ visible: 'false' })] });
  assert.deepEqual(await h.run(), []);
  assert.equal(h.prompts(), 1);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('canonical duplicate hits become one final card without another model call', async t => {
  const h = harness(t, { objects: [draft(), draft({ japanese: 'まど', x: .8 })], results: [hit(), hit(row(), 'detected-1')] });
  const cards = await h.run();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, 'detected-0');
  assert.equal(h.prompts(), 1);
});

test('slow automatic selection cannot hide unresolved objects or ready hits at the preparation cutoff', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const selection = Promise.withResolvers(), entered = Promise.withResolvers();
  const objects = [draft({ x: .1 }), draft({ japanese: '箸', reading: 'はし', chinese: '筷子', meaning: 'chopsticks', x: .5 }),
    draft({ japanese: '冷蔵庫', reading: 'れいぞうこ', chinese: '冰箱', meaning: 'refrigerator', confidence: .8, x: .8 })];
  const candidates = [row({ key: '1000002:0:0', japanese: '箸', reading: 'はし', glossZh: '筷子', glossEn: 'chopsticks' }),
    row({ key: '1000003:0:0', japanese: '橋', reading: 'はし', glossZh: '桥', glossEn: 'bridge' })];
  const h = harness(t, { objects, results: [hit(), { id: 'detected-1', status: 'ambiguous', candidates }, { id: 'detected-2', status: 'miss' }],
    select: () => { entered.resolve(); return selection.promise; },
    lookup: async () => [{ key: '1000004:0:0', entryId: '1000004', sense: 0, japanese: '冷蔵庫', reading: 'れいぞうこ',
      gloss: 'refrigerator', pos: ['n'], fields: [] }],
  });
  const work = prepareScene({ identify: (phase, publish) => h.service.identify(new Blob(['photo']), phase, publish),
    prepareAudio: async () => {}, cancelIdentify: () => h.service.cancelRecognition(),
    timeoutMs: 100, preparationTimeoutMs: 40, recognitionTimeoutMs: 70, entryTimeoutMs: 20 });
  await entered.promise; await flush(); t.mock.timers.tick(40);
  const cards = await work;
  const choice = cards.find(card => card.id === 'detected-1');
  assert.equal(cards.length, 3);
  assert.equal(cards[0].loadState, 'ready');
  assert.equal(choice.needsChoose, undefined);
  assert.equal(choice.dictionaryStatus, 'pending');
  assert.equal(choice.requiresSemanticSelection, true);
  const count = h.frames.length;
  selection.resolve(JSON.stringify({ choices: [] })); await flush();
  assert.equal(h.frames.length, count);
});

test('an in-list model choice cannot teach a verb as an object noun', async () => {
  const verb = { key: '1000005:0:0', entryId: '1000005', sense: 0, japanese: '走る', reading: 'はしる',
    gloss: 'to run', pos: ['v5r'], fields: [] };
  const [card] = await verifyLearningCards([draft({ japanese: '走る', reading: 'はしる', chinese: '运动鞋', confidence: .8 })],
    { info: { edition: 'test' }, lookup: async () => [verb] }, async () => ({ choices: [
      { objectId: 'detected-0', source: 'dictionary', candidateKey: verb.key, chinese: '运动鞋', confidence: .98 },
    ] }));
  assert.notEqual(card.dictionaryStatus, 'matched');
  assert.equal(card.reading, '待核对');
});

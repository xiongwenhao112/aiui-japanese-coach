import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBundledDictionary, dictionaryInfo } from '../modules/dictionary-assets.js';
import hot from '../modules/dictionary-hot.js';
import { createDictionary } from '../modules/dictionary.js';
import { normalizeObjectCard } from '../modules/object-names.js';
import { verifyLearningCards } from '../modules/dictionary-learning.js';
import { createServices } from '../modules/services.js';
import config from '../config.js';

const cases = [
  ['カップ', 'カップ', 'かっぷ'], ['白いコップ', 'コップ', 'こっぷ'],
  ['ｶｯﾌﾟ', 'カップ', 'かっぷ'], ['歯ブラシ', '歯ブラシ', 'はぶらし'],
  ['牙刷', '歯ブラシ', 'はぶらし'], ['ティッシュ', 'ティッシュ', 'てぃっしゅ'],
  ['ティッシュペーパー', 'ティッシュペーパー', 'てぃっしゅぺーぱー'],
  ['纸巾', 'ティッシュ', 'てぃっしゅ'], ['易拉罐', '缶', 'かん'], ['プルタブ缶', '缶', 'かん'],
  ['键盘', 'キーボード', 'きーぼーど'], ['电脑键盘', 'キーボード', 'きーぼーど'],
  ['キーボード', 'キーボード', 'きーぼーど'],
];
const draft = (japanese, index = 0) => ({ id: `detected-${index}`, japanese, chinese: japanese,
  reading: '', visible: true, confidence: 0.99, x: index / 5 });

test('reported common objects including keyboard resolve locally without another model request or large shard', async () => {
  const dictionary = createBundledDictionary();
  for (const [raw, japanese, reading] of cases) {
    const [card] = await verifyLearningCards([draft(raw)], dictionary,
      async () => { assert.fail(`Unexpected model verification for ${raw}`); });
    assert.equal(card.japanese, japanese, raw);
    assert.equal(card.reading, reading, raw);
    assert.equal(card.dictionaryStatus, 'matched', raw);
    assert(card.dictionaryEntryId);
    assert(card.dictionaryGloss);
  }
  assert.equal(dictionary.stats().loads, 0);
});

test('keyboard with only a Chinese name or a wrong model reading gets the actual dictionary lesson and sound hint', async () => {
  for (const japanese of ['', '键盘', 'キーボード']) {
    const [card] = await verifyLearningCards([{ ...draft(japanese), chinese: '键盘', reading: 'ほん', meaning: 'computer keyboard' }],
      createBundledDictionary(), () => assert.fail('Keyboard must not wait for AI completion'));
    assert.equal(card.reading, 'きーぼーど');
    assert.equal(card.romaji, 'kībōdo');
    assert.equal(card.chinesePronunciation, '基波多');
    assert.equal(card.dictionaryStatus, 'matched');
    assert.equal(card.dictionaryEntryId, '1040910');
  }
});

test('common-name fast records preserve every real dictionary candidate including homophones', async () => {
  const full = createDictionary(dictionaryInfo, async (group, number) =>
    (await import(`../assets/dictionary/${group}-${String(number).padStart(3, '0')}.js`)).default());
  const fast = createBundledDictionary();
  assert.equal(hot.edition, dictionaryInfo.edition);
  for (const query of Object.keys(hot.index)) {
    assert.deepEqual(await fast.lookup(query, '', 1000), await full.lookup(query, '', 1000), query);
  }
});

test('normalizing common descriptions cannot turn compound nouns or conflicting Chinese labels into a different object', () => {
  for (const japanese of ['カップ麺', '紙コップ', 'トイレットペーパー', '電動歯ブラシ', '冷蔵庫']) {
    assert.equal(normalizeObjectCard({ ...draft(japanese), chinese: '牙刷' }).japanese, japanese);
  }
});

test('a reading lookup only proposes candidates and a verified choice never keeps an unmatched compound as its dictionary spelling', async () => {
  const dictionary = createBundledDictionary();
  const card = { ...draft('家庭用の冷蔵庫'), reading: 'れいぞうこ', chinese: '冰箱' };
  const candidate = (await dictionary.lookup('れいぞうこ')).find((value) => /refrigerator/.test(value.gloss));
  const [pending] = await verifyLearningCards([card], dictionary, async () => ({ choices: [] }));
  assert.equal(pending.dictionaryStatus, 'unmatched');
  assert.equal(pending.reading, '待核对');
  const [matched] = await verifyLearningCards([card], dictionary, async () => ({ choices: [{
    objectId: card.id, source: 'dictionary', candidateKey: candidate.key, chinese: '冰箱', confidence: 0.95,
  }] }));
  assert.equal(matched.dictionaryStatus, 'matched');
  assert.equal(matched.japanese, candidate.japanese);
  assert.notEqual(matched.japanese, card.japanese);
});

test('network, timeout and malformed verification are distinguishable and do not falsely ask to rephotograph an unmatched dictionary word', async () => {
  for (const [reason, select] of [
    ['request', async () => { throw Error('network'); }],
    ['timeout', async () => { throw Error('联网核对超时'); }],
    ['format', async () => 'broken'],
  ]) {
    const [card] = await verifyLearningCards([draft('冷蔵庫')], createBundledDictionary(), select);
    assert.equal(card.verificationIssue, reason);
    assert.equal(card.dictionaryStatus, 'uncertain');
    assert.match(card.pronunciationNote, /重试/);
    assert(!card.pronunciationNote.includes('词典未匹配'));
  }
});

function model(context, prompt) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'LanguageModel');
  globalThis.LanguageModel = { availability: async () => 'available', create: async () => ({ prompt, destroy() {} }) };
  context.after(() => {
    if (original) Object.defineProperty(globalThis, 'LanguageModel', original); else delete globalThis.LanguageModel;
  });
}

test('a scene with the reported daily objects needs only the photo model call', async (context) => {
  let requests = 0;
  model(context, async () => {
    assert.equal(++requests, 1);
    return JSON.stringify({ objects: ['カップ', '牙刷', '纸巾', '易拉罐'].map((name, index) => ({ ...draft(name, index),
      chinese: ['杯子', '牙刷', '纸巾', '易拉罐'][index] })) });
  });
  const dictionary = createBundledDictionary();
  const services = createServices({ ...config, dictionary }, { arrayBufferToBase64: () => 'cGhvdG8=' });
  context.after(() => services.dispose());
  const cards = await services.identify(new Blob(['photo']));
  assert.equal(cards.length, 4);
  assert(cards.every((card) => card.dictionaryStatus === 'matched'));
  assert.equal(requests, 1);
  assert.equal(dictionary.stats().loads, 0);
});

test('retry verifies pending cards from preserved text evidence after photo release and preserves learned cards', async (context) => {
  const dictionary = createBundledDictionary();
  const candidate = (await dictionary.lookup('冷蔵庫')).find((item) => /refrigerator/.test(item.gloss));
  let requests = 0;
  model(context, async (input) => {
    requests++;
    if (requests === 1) return JSON.stringify({ objects: [{ ...draft('コップ'), chinese: '杯子' }, { ...draft('冷蔵庫', 1), chinese: '冰箱', meaning: 'refrigerator', objectDescription: '直立箱体有两扇门' }] });
    if (requests === 2) throw Error('network');
    assert.equal(requests, 3);
    assert.equal(typeof input, 'string');
    assert.match(input, /detected-1/);
    assert.match(input, /refrigerator/);
    assert.match(input, /直立箱体有两扇门/);
    return JSON.stringify({ choices: [{ objectId: 'detected-1', source: 'dictionary', candidateKey: candidate.key,
      chinese: '冰箱', confidence: 0.95 }] });
  });
  const services = createServices({ ...config, dictionary }, {
    arrayBufferToBase64: (bytes) => Buffer.from(bytes).toString('base64'),
  });
  context.after(() => services.dispose());
  const cards = await services.identify(new Blob(['photo'], { type: 'image/jpeg' }));
  cards[0].practiced = true;
  assert.equal(cards[1].dictionaryStatus, 'uncertain');
  services.clearPhoto();
  const updated = await services.recheck(cards);
  assert.equal(requests, 3);
  assert(updated.every((card) => card.dictionaryStatus === 'matched'));
  assert.equal(updated[0].practiced, true);
  services.clearPhoto();
  await assert.rejects(services.recheck(cards.map(card => ({ ...card, meaning: '', objectDescription: '' }))), /物品信息不足/);
});

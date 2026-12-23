import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyLearningCards, resolveLearningCards } from '../modules/dictionary-learning.js';
import { buildLessonText } from '../modules/words.js';
import { synthesisRequest } from '../modules/speech-protocol.js';
import { realDictionary } from './dictionary-fixture.mjs';

const draft = { id: 'new-0', japanese: 'マグの中身', reading: 'wrong', chinese: '杯中饮料', objectDescription: '杯内可见液体', visible: true, confidence: 0.99, x: 0.3 };
const answer = (patch = {}) => ({ objectId: 'new-0', source: 'ai', candidateKey: null, visible: true,
  japanese: 'コーヒー', reading: 'こーひー', chinese: '咖啡', meaning: 'coffee', romaji: 'kōhī',
  chinesePronunciation: '', confidence: 0.96, ...patch });
const verify = async (choice, card = draft, dictionary = realDictionary()) =>
  (await verifyLearningCards([card], dictionary, async () => ({ choices: [choice] })))[0];

test('an AI-proposed name found in JMdict stays unplayable until its real sense is selected', async () => {
  const dictionary = realDictionary();
  assert.deepEqual(await dictionary.lookup(draft.japanese), []);
  const card = await verify(answer(), draft, dictionary);
  assert.equal(card.dictionaryStatus, 'unmatched');
  assert.equal(card.verificationIssue, 'rename');
  assert.equal(card.japanese, 'コーヒー');
  assert.equal(card.recognitionReading, 'こーひー');
  assert.equal(card.reading, '待核对');
  assert.throws(() => buildLessonText(card), /尚未核对/);
});

test('AI can supply an unlisted name without inventing dictionary provenance', async () => {
  const dictionary = { info: { edition: 'test' }, lookup: async () => [] };
  const card = await verify(answer({ japanese: 'リユーザブルマグ', reading: 'りゆーざぶるまぐ',
    chinese: '可重复使用的杯子', meaning: 'reusable mug', romaji: 'bad' }), draft, dictionary);
  assert.equal(card.dictionaryStatus, 'ai');
  assert.equal(card.romaji, 'riyūzaburumagu');
  assert.equal(card.dictionaryCandidate, '');
  assert.equal(card.dictionarySense, null);
});

test('AI cannot bypass a known dictionary sense even with a legal reading', async () => {
  const base = { ...draft, japanese: '生物', chinese: '生鲜食物' };
  const card = await verify(answer({ japanese: '生物', reading: 'なまもの', chinese: '生鲜食物', meaning: 'raw food', romaji: 'namamono' }), base);
  assert.equal(card.dictionaryStatus, 'uncertain');
  assert.equal(card.verificationIssue, 'rename');
  assert.throws(() => buildLessonText(card), /尚未核对/);
  const wrong = await verify(answer({ japanese: '冷蔵庫', reading: 'ほん', chinese: '冰箱', romaji: 'hon' }));
  assert.equal(wrong.dictionaryStatus, 'unmatched');
  assert.throws(() => buildLessonText(wrong), /尚未核对/);
});

test('completed AI choices with low confidence, unseen objects, sentences, forged keys or conflicting kana are skipped', async () => {
  for (const patch of [{ confidence: 0.89 }, { confidence: '0.99' }, { visible: false }, { visible: undefined },
    { source: 'unresolved' }, { candidateKey: 'fake:0:0' }, { reading: 'これはこーひーです' },
    { japanese: 'これはコーヒーです' }, { japanese: '<speak>コーヒー</speak>' },
    { japanese: 'リユーザブルマグ', reading: 'ほん' }, { reading: '' }]) {
    const card = await verify(answer(patch));
    assert.equal(card.dictionaryStatus, 'skipped', JSON.stringify(patch));
  }
});

test('an unavailable AI reply never reuses the original unchecked reading', async () => {
  const [card] = await verifyLearningCards([draft], realDictionary(), async () => { throw new Error('offline'); });
  assert.equal(card.dictionaryStatus, 'unmatched');
  assert.equal(card.reading, '待核对');
});

test('an omitted second-round hint preserves the first hint only if the actual reading stayed the same', async () => {
  const card = { ...draft, japanese: 'コーヒー', reading: 'こーひー', chinese: '咖啡', chinesePronunciation: '阔希' };
  const dictionary = { info: { edition: 'test' }, lookup: async () => [] };
  const kept = await verify(answer(), card, dictionary);
  assert.equal(kept.chinesePronunciation, '阔希');
  const changed = await verify(answer(), { ...card, reading: 'ほん' }, dictionary);
  assert.equal(changed.chinesePronunciation, '暂缺');
  const copiedMeaning = await verify(answer(), { ...card, chinesePronunciation: '咖啡' }, dictionary);
  assert.equal(copiedMeaning.chinesePronunciation, '暂缺');
});

test('cancellation during the proposed-word recheck cannot return an AI card', async () => {
  let calls = 0;
  let cancelled = false;
  const dictionary = { info: { edition: 'test' }, lookup: async () => { if (++calls === 2) cancelled = true; return []; } };
  await assert.rejects(verifyLearningCards([draft], dictionary, async () => ({ choices: [answer()] }),
    () => { if (cancelled) throw new Error('cancelled'); }), /cancelled/);
});

test('AI renaming cannot displace an existing dictionary-backed card for the same object', async () => {
  const results = await verifyLearningCards([draft, { ...draft, id: 'book', japanese: '本', reading: 'ほん', chinese: '书', x: 0.7 }],
    realDictionary(), async () => ({ choices: [answer({ japanese: '本', reading: 'ほん', romaji: 'hon', chinese: '书' })] }));
  assert.equal(results.length, 1);
  assert.equal(results[0].dictionaryStatus, 'matched');
  assert.equal(results[0].japanese, '本');
});


test('an AI-proposed known word cannot remain playable when the following text selection fails', async () => {
  let calls = 0;
  const frames = [];
  const [card] = await resolveLearningCards([draft], realDictionary(), async () => {
    if (++calls === 1) return { choices: [answer()] };
    throw new Error('controlled selection failure');
  }, undefined, undefined, cards => frames.push(cards));
  assert.equal(calls, 2);
  assert.equal(card.dictionaryStatus, 'uncertain');
  assert.equal(card.verificationIssue, 'request');
  assert.throws(() => buildLessonText(card), /尚未核对/);
  assert(frames.every(cards => cards.every(item => item.dictionaryStatus !== 'ai' && item.dictionaryStatus !== 'matched')));
});

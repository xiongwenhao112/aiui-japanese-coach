import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { WORDS, buildLessonText } from '../modules/words.js';
import { createDictionary, entryCandidates, dictionaryBucket } from '../modules/dictionary.js';
import { reviewedCandidate, reviewedMeanings, verifyLearningCards } from '../modules/dictionary-learning.js';
import { parseObjects } from '../modules/recognition.js';
import { synthesisRequest } from '../modules/speech-protocol.js';
import { realDictionary, dictionaryInfo, dictionaryRoot } from './dictionary-fixture.mjs';

test('complete official snapshot has intact shards, license files and far more than the edited lessons', async () => {
  assert(dictionaryInfo.entries >= 200000);
  assert(dictionaryInfo.readings > dictionaryInfo.entries);
  assert(dictionaryInfo.senses > dictionaryInfo.entries);
  assert.equal(Object.keys(dictionaryInfo.files).length, dictionaryInfo.buckets * 2);
  for (const [path, expected] of Object.entries(dictionaryInfo.files)) {
    const bytes = await readFile(new URL(path, dictionaryRoot));
    assert.equal(bytes.length, expected.bytes, path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), expected.sha256, path);
  }
  for (const name of ['EDRDG-LICENCE.html', 'JMDICT-DOCUMENTATION.html', 'CC-BY-SA-4.0.txt']) {
    assert((await readFile(new URL(name, dictionaryRoot))).length > 1000);
  }
});

test('all edited lessons match both a legal dictionary reading and the intended meaning', async () => {
  const dictionary = realDictionary();
  for (const word of WORDS) {
    const candidates = await dictionary.lookup(word.japanese, word.reading);
    const reviewed = reviewedCandidate(word, candidates);
    const matches = candidates.filter(item => item.reading === word.reading && item.pos.includes('n') && reviewedMeanings[word.id]?.test(item.gloss));
    assert(matches.length > 0, word.japanese);
    const identities = new Set(matches.map(item => `${item.entryId}:${item.sense}:${item.reading}`));
    if (identities.size === 1) assert.equal(reviewed.candidate.reading, word.reading);
    else assert.equal(reviewed, null, `${word.japanese}: multiple dictionary senses require semantic selection`);
  }
  assert(dictionary.stats().cachedShards <= 8);
});

test('unseen refrigerator, microwave and bicycle resolve against the real full dictionary', async () => {
  const dictionary = realDictionary();
  for (const [japanese, reading, gloss] of [
    ['冷蔵庫', 'れいぞうこ', /refrigerator/i], ['電子レンジ', 'でんしれんじ', /microwave oven/i],
    ['自転車', 'じてんしゃ', /bicycle/i], ['鼻', 'はな', /nose/i], ['ヘッドホン', 'へっどほん', /headphone/i],
  ]) {
    assert(!WORDS.some((word) => word.japanese === japanese));
    const candidates = await dictionary.lookup(japanese, reading);
    assert(candidates.some((item) => item.reading === reading && gloss.test(item.gloss)), japanese);
  }
  assert.deepEqual(await dictionary.lookup('架空の物体あいうえお'), []);
});

test('spelling, reading and sense restrictions never create illegal combinations', () => {
  const entry = { k: [['上手', true, []], ['上手い', false, []]],
    r: [['じょうず', ['上手'], false, true, []], ['うまい', ['上手い'], false, true, []],
      ['て', [], true, false, []]],
    s: [[['上手'], ['じょうず'], ['adj-na'], ['skillful'], [], []],
      [['上手い'], ['うまい'], ['adj-i'], ['delicious'], [], []]],
  };
  const candidates = entryCandidates(entry, 1, '上手');
  assert.deepEqual(candidates.map(({ reading, gloss }) => [reading, gloss]), [['じょうず', 'skillful']]);
  assert.equal(entryCandidates(entry, 1, '上手い')[0].reading, 'うまい');
});

test('real ambiguous words preserve multiple meanings and reading choices', async () => {
  const candidates = await realDictionary().lookup('生物', '', 80);
  assert(candidates.some((item) => item.reading === 'せいぶつ' && /living|organism/i.test(item.gloss)));
  assert(candidates.some((item) => item.reading === 'なまもの' && /raw|fresh|perishable/i.test(item.gloss)));
  assert.equal(new Set(candidates.map((item) => item.key)).size, candidates.length);
  assert.equal(synthesisRequest({ text: 'なまもの', language: 'Japanese' }, {}, {
    japanese: '生物', reading: 'なまもの', dictionaryStatus: 'matched',
  }).input.text, 'なまもの。');
});

test('new words use selected dictionary readings and regenerate teaching fields from that selection', async () => {
  const dictionary = realDictionary();
  const drafts = parseObjects({ objects: [{ japanese: '冷蔵庫', chinese: '冰箱', reading: 'wrong',
    chinesePronunciation: '旧的错误提示', visible: true, confidence: 0.99, x: 0.2 }] }, { draft: true });
  assert.equal(drafts.length, 1);
  const candidate = (await dictionary.lookup('冷蔵庫')).find((item) => /refrigerator/i.test(item.gloss));
  const [card] = await verifyLearningCards(drafts, dictionary, async (prompt) => {
    assert(prompt.includes(candidate.key));
    return { choices: [{ objectId: drafts[0].id, candidateKey: candidate.key, chinese: '冰箱',
      romaji: 'wrong', chinesePronunciation: '雷奏阔', confidence: 0.95 }] };
  });
  assert.equal(card.dictionaryStatus, 'matched');
  assert.equal(card.reading, 'れいぞうこ');
  assert.equal(card.romaji, 'reizouko');
  assert.equal(card.chinesePronunciation, '雷奏阔');
  assert.equal(card.dictionaryEdition, dictionaryInfo.edition);
  assert(!buildLessonText(card).includes('旧的'));
});

test('completed unresolved choices are skipped while malformed responses retain retry and neither can be spoken', async () => {
  const dictionary = realDictionary();
  const base = { id: 'new-1', japanese: '冷蔵庫', chinese: '冰箱', reading: 'ほん' };
  for (const response of ['broken', { choices: [] }, { choices: [{ objectId: 'new-1',
    candidateKey: 'fake:0:0', chinese: '冰箱', confidence: 1 }] }]) {
    const [card] = await verifyLearningCards([base], dictionary, async () => response);
    assert.equal(card.dictionaryStatus, typeof response === 'string' || response.choices.length === 0 ? 'uncertain' : 'skipped');
    assert.equal(card.reading, '待核对');
    assert.throws(() => buildLessonText(card), /尚未核对/);
  }
  const [missing] = await verifyLearningCards([{ ...base, japanese: '架空の物体あいうえお' }], dictionary,
    async (prompt) => { assert(prompt.includes('source:"ai"')); return { choices: [] }; });
  assert.equal(missing.dictionaryStatus, 'unmatched');
  const [failure] = await verifyLearningCards([base], dictionary, async () => { throw new Error('offline'); });
  assert.equal(failure.dictionaryStatus, 'uncertain');
});

test('dictionary matching cannot be overridden by an unrelated Chinese alias or homophone', async () => {
  const dictionary = realDictionary();
  const candidate = (await dictionary.lookup('鼻')).find((item) => /nose/i.test(item.gloss));
  const [card] = await verifyLearningCards([{ id: 'nose', japanese: '鼻', chinese: '花', reading: 'はな' }],
    dictionary, async () => ({ choices: [{ objectId: 'nose', candidateKey: candidate.key, chinese: '鼻子', confidence: 0.9,
      romaji: 'hana', chinesePronunciation: '哈娜' }] }));
  assert.equal(card.dictionaryStatus, 'matched');
  assert.equal(card.japanese, '鼻');
  assert.equal(card.chinese, '鼻子');
  assert.equal(card.dictionaryEntryId, candidate.entryId);
});

test('repeated shard loads are coalesced, cached reads are bounded and clearing releases parsed data', async () => {
  let loads = 0;
  const dictionary = createDictionary({ buckets: 256 }, async () => { loads++; await Promise.resolve(); return {}; }, 2);
  await Promise.all([dictionary.lookup('冷蔵庫'), dictionary.lookup('冷蔵庫')]);
  assert.equal(loads, 1);
  await dictionary.lookup('冷蔵庫');
  assert.equal(loads, 1);
  for (const query of ['本', '机', '壁', '書', '椅子']) await dictionary.lookup(query);
  assert.equal(dictionary.stats().cachedShards, 2);
  dictionary.clear();
  assert.equal(dictionary.stats().cachedShards, 0);
  assert.equal(dictionaryBucket('𠮷'), 181);
});

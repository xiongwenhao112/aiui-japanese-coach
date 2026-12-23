import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameDictionaryPronunciation, sameLongVowelReading, speechTextKey } from '../modules/speech-validation.js';

const card = { japanese: 'ボウル', reading: 'ぼうる', dictionaryStatus: 'matched',
  dictionaryCandidate: '1123750:0:0', dictionaryEntryId: '1123750', dictionarySense: 0 };
const variant = { japanese: 'ボール', reading: 'ぼーる', key: '1123750:1:0', entryId: '1123750', sense: 0 };

test('long-mark comparison preserves vowel length, contracted kana and foreign kana', () => {
  for (const [a, b] of [
    ['ぼうる', 'ぼーる'], ['ほお', 'ほー'], ['けい', 'けー'], ['ねえ', 'ねー'],
    ['かあ', 'かー'], ['にい', 'にー'], ['くう', 'くー'],
    ['きょう', 'きょー'], ['きゅう', 'きゅー'], ['ぎゃあ', 'ぎゃー'],
    ['しぇい', 'しぇー'], ['てぃい', 'てぃー'], ['ヴォウ', 'ヴォー'],
    ['がっこう', 'がっこー'], ['すうぱあ', 'すーぱー'],
  ]) {
    assert.equal(sameLongVowelReading(a, b), true, `${a} / ${b}`);
    assert.equal(sameLongVowelReading(b, a), true, `${b} / ${a}`);
  }
});

test('long-mark comparison cannot discard morae, alter consonants or normalize arbitrary ou/ei', () => {
  for (const [a, b] of [
    ['ぼうる', 'ぼる'], ['ぼーる', 'ぼる'], ['こう', 'こお'], ['けい', 'けえ'],
    ['ぼうる', 'ほーる'], ['かい', 'かー'], ['けう', 'けー'], ['こい', 'こー'],
    ['かった', 'かーた'], ['きょう', 'きよう'], ['きゅー', 'きゆう'],
    ['ぼーる', 'ぼうるです'], ['ぼーる', 'ぼうるぼうる'],
    ['ーる', 'うる'], ['んー', 'んう'], ['っー', 'っう'], ['ぁー', 'ぁあ'],
    ['きゃー', 'きやあ'], ['こーー', 'こうう'], ['こーう', 'こうー'], ['うぁー', 'うぁあ'],
    ['ぼ・うる', 'ぼ・ーる'], ['', ''],
  ]) {
    assert.equal(sameLongVowelReading(a, b), false, `${a} / ${b}`);
    assert.equal(sameLongVowelReading(b, a), false, `${b} / ${a}`);
  }
});

test('only an exact full candidate form within the selected entry and sense may certify a variant', () => {
  assert.equal(sameDictionaryPronunciation(variant, card, card.reading, speechTextKey('ボール')), true);
  assert.equal(sameDictionaryPronunciation(variant, card, card.reading, 'ぼーる'), true);
  const written = { ...variant, japanese: '碗', reading: 'ぼーる' };
  assert.equal(sameDictionaryPronunciation(written, card, card.reading, 'ぼーる'), true,
    'A full kana reading may resolve to a canonical kanji spelling');
  for (const transcript of ['ぼーるです', 'ぼーるぼーる', 'ほーる', '別の言葉', '', undefined]) {
    assert.equal(sameDictionaryPronunciation(variant, card, card.reading, transcript), false, String(transcript));
  }
  for (const invalid of [
    { ...variant, key: '1123550:0:0', entryId: '1123550' },
    { ...variant, key: '1123750:1:1', sense: 1 },
    { ...variant, key: '1123550:1:0' },
    { ...variant, key: '1123750:1:1' },
    { ...variant, key: 'untrusted' },
    null,
  ]) assert.equal(sameDictionaryPronunciation(invalid, card, card.reading, 'ぼーる'), false);
  assert.equal(sameDictionaryPronunciation(variant, { ...card, dictionaryCandidate: '1123550:0:0' }, card.reading, 'ぼーる'), false);
  assert.equal(sameDictionaryPronunciation(variant, { ...card, dictionaryStatus: 'ai' }, card.reading, 'ぼーる'), false);
});

test('same-entry metadata never permits a different reading, even with a valid exact form', () => {
  const selected = { japanese: '生物', reading: 'なまもの', dictionaryStatus: 'matched',
    dictionaryCandidate: '123:0:0', dictionaryEntryId: '123', dictionarySense: 0 };
  const other = { japanese: '生物', reading: 'せいぶつ', key: '123:1:0', entryId: '123', sense: 0 };
  assert.equal(sameDictionaryPronunciation(other, selected, selected.reading, 'せいぶつ'), false);
  assert.equal(sameDictionaryPronunciation(other, selected, selected.reading, '生物'), false);
  assert.equal(sameDictionaryPronunciation({ ...other, japanese: '生もの', reading: 'なまもの', key: '123:0:0' },
    selected, selected.reading, '生もの'), true);
});

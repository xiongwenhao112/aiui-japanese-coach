import test from 'node:test';
import assert from 'node:assert/strict';
import { uniqueCandidate, percentile, speechBody } from '../tools/live-service-utils.mjs';

const word = { japanese: 'マウス', reading: 'まうす', glossTerms: ['mouse'] };
const candidate = { japanese: 'マウス', reading: 'まうす', pos: ['n'], gloss: 'mouse (computer)', entryId: '123', sense: 0, key: '123:0:0' };
test('prewarming requires unique spelling, reading and meaning, never first ambiguous candidate', () => {
  assert.equal(uniqueCandidate(word, [candidate]), candidate);
  assert.throws(() => uniqueCandidate(word, [candidate, { ...candidate, sense: 1 }]), /AMBIGUOUS/);
  assert.throws(() => uniqueCandidate(word, [{ ...candidate, reading: 'まーす' }]), /NO_EXACT/);
  assert.throws(() => uniqueCandidate(word, [{ ...candidate, gloss: 'computer peripheral' }]), /NO_EXACT/);
});
test('speech request retains dictionary identity and kana, no teaching labels or Chinese', () => {
  assert.deepEqual(JSON.parse(speechBody(candidate)), { text: 'まうす', card: {
    japanese: 'マウス', hiragana: 'まうす', dictionaryStatus: 'matched', dictionaryCandidate: '123:0:0',
  } });
  assert.equal(percentile([], .95), null);
  assert.equal(percentile([1, 5, 3, 2], .5), 2);
});
test('prewarming can distinguish the literal sense from a qualified homonym', () => {
  const literal = { ...candidate, japanese: '鍵', reading: 'かぎ', gloss: 'key' };
  const metaphor = { ...literal, sense: 1, gloss: 'key (to a problem, success, etc.); clue' };
  assert.equal(uniqueCandidate({ japanese: '鍵', reading: 'かぎ', glossTerms: ['key'] }, [metaphor, literal]), literal);
});

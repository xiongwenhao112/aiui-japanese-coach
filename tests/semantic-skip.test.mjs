import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveLearningCards, verifyLearningCards, dedupeLearningCards } from '../modules/dictionary-learning.js';
import { canSpeakCard } from '../modules/words.js';

const draft = (id = 'x', patch = {}) => ({ id, japanese: '器具', reading: 'きぐ', chinese: '器具', meaning: 'tool',
  objectDescription: '桌面上带把手的器具', visible: true, confidence: .85, lookupNames: [], x: 0, ...patch });
const candidate = { key: '1000000:0:0', entryId: '1000000', sense: 0, japanese: '器具', reading: 'きぐ',
  gloss: 'instrument; tool', pos: ['n'], fields: [] };
const dictionary = (lookup = async () => [candidate]) => ({ info: { edition: 'test' }, lookup });
const itemsIn = prompt => JSON.parse(prompt.slice(prompt.lastIndexOf('如下：\n') + 4));
const unresolved = objectId => ({ objectId, source: 'unresolved', candidateKey: null });
const rename = item => ({ objectId: item.objectId, source: 'lookup', candidateKey: null, japanese: '新器具',
  reading: 'しんきぐ', chinese: item.chinese, meaning: item.meaning, visible: true, confidence: .95, lookupNames: [] });

test('explicit completed semantic uncertainty publishes a skipped marker with the original id', async () => {
  const frames = [];
  const [card] = await resolveLearningCards([draft()], dictionary(), async () => ({ choices: [unresolved('x')] }),
    undefined, undefined, cards => frames.push(cards));
  assert.equal(card.id, 'x'); assert.equal(card.dictionaryStatus, 'skipped'); assert.equal(card.verificationIssue, 'unresolved');
  assert(!canSpeakCard(card)); assert(frames.some(frame => frame[0].dictionaryStatus === 'pending'));
  assert.equal(frames.at(-1)[0].dictionaryStatus, 'skipped');
});

test('omitted, duplicate or foreign-id choices retain a retryable response-incomplete card', async () => {
  for (const choices of [[], [unresolved('x'), unresolved('x')], [unresolved('foreign')]]) {
    const [card] = await verifyLearningCards([draft()], dictionary(), async () => ({ choices }));
    assert.equal(card.dictionaryStatus, 'uncertain'); assert.equal(card.verificationIssue, 'missing-choice');
  }
});

test('format, request, timeout, dictionary outage and prompt overflow remain technical retries', async () => {
  for (const kind of ['format', 'request', 'timeout', 'dictionary-network', 'input-limit']) {
    let calls = 0;
    const d = dictionary(async () => {
      if (kind === 'dictionary-network') throw Object.assign(Error('controlled outage'), { name: 'DictionaryUnavailable' });
      return [{ ...candidate, japanese: kind === 'input-limit' ? '長'.repeat(70000) : candidate.japanese }];
    });
    const [card] = await resolveLearningCards([draft()], d, async () => {
      calls++;
      if (kind === 'format') return '{broken';
      throw Error(kind === 'timeout' ? 'controlled timeout' : 'controlled request failure');
    });
    assert.notEqual(card.dictionaryStatus, 'skipped', kind); assert.equal(card.verificationIssue, kind);
    assert.equal(calls, ['dictionary-network', 'input-limit'].includes(kind) ? 0 : 1);
  }
});

test('rename stays pending between passes and becomes skipped only after both completed passes exhaust', async () => {
  const frames = []; let calls = 0;
  const [card] = await resolveLearningCards([draft()], dictionary(async () => []), async prompt => {
    calls++;
    assert(!frames.some(frame => frame.some(card => card.dictionaryStatus === 'skipped')));
    return { choices: itemsIn(prompt).map(rename) };
  }, undefined, undefined, cards => frames.push(cards));
  assert.equal(calls, 2); assert.equal(card.dictionaryStatus, 'skipped'); assert.equal(card.verificationIssue, 'rename');
  assert.equal(frames.at(-1)[0].dictionaryStatus, 'skipped');
  assert(frames.slice(0, -1).some(frame => frame[0].verificationIssue === 'rename' && frame[0].dictionaryStatus !== 'skipped'));
});

test('a corrected name may still become a matched word on its second pass', async () => {
  let calls = 0;
  const fixed = { ...candidate, japanese: '新器具', reading: 'しんきぐ' };
  const [card] = await resolveLearningCards([draft()], dictionary(async word => word === '新器具' ? [fixed] : []), async prompt => {
    const item = itemsIn(prompt)[0]; calls++;
    return { choices: [calls === 1 ? rename(item) : { objectId: item.objectId, source: 'dictionary',
      candidateKey: fixed.key, chinese: item.chinese, confidence: .95 }] };
  });
  assert.equal(calls, 2); assert.equal(card.dictionaryStatus, 'matched'); assert.equal(card.reading, 'しんきぐ');
});

test('a later technical failure preserves earlier rename intermediates instead of skipping incomplete analysis', async () => {
  for (const failAt of [2, 4]) {
    let calls = 0;
    const cards = Array.from({ length: 11 }, (_, i) => draft(`x${i}`, { japanese: `器具${i}`, x: i }));
    const results = await resolveLearningCards(cards, dictionary(async () => []), async prompt => {
      if (++calls === failAt) throw Error('controlled network failure');
      return { choices: itemsIn(prompt).map(item => ({ ...rename(item), japanese: `新器具${item.objectId.slice(1)}` })) };
    });
    assert.equal(calls, failAt); assert.equal(results.length, 11);
    assert(results.some(card => card.verificationIssue === 'rename'));
    assert(results.some(card => card.verificationIssue === 'request'));
    assert(results.every(card => card.dictionaryStatus !== 'skipped'));
  }
});

test('skipped original ids survive same-name dedupe and override stale states only for their own id', () => {
  const good = { ...draft('a'), dictionaryStatus: 'matched', dictionaryEntryId: '1000000', dictionarySense: 0 };
  const skipped = { ...draft('b'), dictionaryStatus: 'skipped', verificationIssue: 'unresolved' };
  assert.deepEqual(dedupeLearningCards([good, skipped]).map(card => card.id), ['a', 'b']);
  assert.deepEqual(dedupeLearningCards([good, { ...skipped, id: 'a' }]).map(card => card.dictionaryStatus), ['skipped']);
});

test('skipped results cannot be revived by an old AI card or dictionaryAvailable repair flag', async () => {
  let calls = 0;
  const [card] = await resolveLearningCards([draft('x', { dictionaryStatus: 'ai', dictionaryAvailable: true })], dictionary(), async () => {
    calls++; return { choices: [unresolved('x')] };
  });
  assert.equal(calls, 1); assert.equal(card.dictionaryStatus, 'skipped');
  await resolveLearningCards([card], dictionary(() => assert.fail('terminal item must not be retrieved again')),
    () => assert.fail('terminal item must not be sent again'));
});

test('missing first-pass AI description gets one completion attempt then skips without accepting invented description', async () => {
  let calls = 0;
  const [card] = await resolveLearningCards([draft('x', { japanese: 'リユーザブルマグ', reading: 'りゆーざぶるまぐ',
    chinese: '可重复使用的杯子', meaning: 'reusable mug', objectDescription: '', confidence: .98 })], dictionary(async () => []), async () => {
    calls++;
    return { choices: [{ objectId: 'x', source: 'ai', candidateKey: null, japanese: 'リユーザブルマグ',
      reading: 'りゆーざぶるまぐ', chinese: '可重复使用的杯子', meaning: 'reusable mug',
      objectDescription: 'invented unseen detail', visible: true, confidence: .98 }] };
  });
  assert.equal(calls, 1); assert.equal(card.dictionaryStatus, 'skipped');
  assert.equal(card.verificationIssue, 'incomplete-evidence'); assert.equal(card.objectDescription, '');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createBundledDictionary } from '../modules/dictionary-assets.js';
import { resolveLearningCards, directCandidate, reviewedCandidate } from '../modules/dictionary-learning.js';
import { parseObjects } from '../modules/recognition.js';
import { canSpeakCard } from '../modules/words.js';
import { createServices, Cancelled } from '../modules/services.js';
import config from '../config.js';
import { VERIFICATION_CONCURRENCY } from '../modules/learning-limits.js';

const fixture = JSON.parse(await readFile(new URL('../test-assets/performance-objects.json', import.meta.url)));
const drafts = () => parseObjects({ objects: fixture.objects.map((item, index) => ({ ...item, visible: true,
  confidence: 0.98, x: index / 10, chinesePronunciation: '' })) }, { draft: true });
const manyDrafts = () => Array.from({ length: 35 }, (_, index) => ({ id: `many-${index}`, japanese: `物品${index}`,
  reading: 'もの', chinese: `物体${index}`, visible: true, confidence: 0.95, x: index / 35 }));
const itemsIn = prompt => JSON.parse(prompt.slice(prompt.lastIndexOf('如下：\n') + 4));
const candidateFor = japanese => ({ key: `${Number(japanese.slice(2)) + 1}:0:0`, entryId: String(Number(japanese.slice(2)) + 1),
  sense: 0, japanese, reading: 'もの', gloss: 'object', pos: ['n'], fields: [] });

test('all 35 objects are verified and published while dictionary work stays within its concurrency budget', async () => {
  let active = 0, peak = 0, requests = 0;
  const snapshots = [];
  const dictionary = { info: { edition: 'test' }, lookup: async japanese => {
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return [candidateFor(japanese)];
  } };
  const cards = await resolveLearningCards(manyDrafts(), dictionary, async prompt => {
    requests++;
    return { choices: itemsIn(prompt).map(item => ({ objectId: item.objectId, source: 'dictionary',
      candidateKey: item.candidates[0].key, chinese: item.chinese, confidence: 0.95 })) };
  }, undefined, undefined, partial => snapshots.push(partial));
  assert.equal(peak, VERIFICATION_CONCURRENCY);
  assert.equal(active, 0);
  assert.equal(requests, 4);
  assert.equal(cards.length, 35);
  assert(cards.every(card => card.dictionaryStatus === 'matched'));
  assert.deepEqual(cards.map(card => card.id), manyDrafts().map(card => card.id));
  assert(snapshots.length > 1);
  assert(snapshots.every(partial => partial.length === 35), 'in-flight and later objects remain visible as pending cards');
});

test('cancelling a long verification prevents queued objects from starting and rejects late lookup results', async () => {
  let cancelled = false, requests = 0, published = 0;
  const lookups = [];
  const dictionary = { info: { edition: 'test' }, lookup: japanese => new Promise(resolve => lookups.push({ japanese, resolve })) };
  const work = resolveLearningCards(manyDrafts(), dictionary, () => { requests++; return { choices: [] }; },
    () => { if (cancelled) throw new Error('cancelled'); }, undefined, () => { published++; });
  const rejection = assert.rejects(work, /cancelled/);
  assert.equal(lookups.length, VERIFICATION_CONCURRENCY);
  cancelled = true;
  for (const item of lookups) item.resolve([candidateFor(item.japanese)]);
  await rejection;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lookups.length, VERIFICATION_CONCURRENCY);
  assert.equal(requests, 0);
  assert.equal(published, 0);
});

test('ten non-curated objects match exact legal meanings locally without any second model request', async () => {
  const snapshots = [];
  const cards = await resolveLearningCards(drafts(), createBundledDictionary(), () => assert.fail('Redundant model request'),
    undefined, undefined, (partial) => snapshots.push(partial));
  assert.equal(cards.length, 10);
  assert(cards.every((card) => card.dictionaryStatus === 'matched' && card.dictionaryCandidate && card.romaji !== '暂缺'));
  assert(snapshots.some((cards) => cards.some(canSpeakCard) && cards.some((card) => !canSpeakCard(card))));
  const mouse = cards.find((card) => card.japanese === 'マウス');
  assert.match(mouse.dictionaryGloss, /computer/);
  const driver = cards.find((card) => card.japanese === 'ドライバー');
  assert.equal(driver.dictionaryGloss, 'screwdriver');
});

test('ambiguity, conflicting identity, low confidence, bad reading and invisible objects cannot take the shortcut', async () => {
  const dictionary = createBundledDictionary();
  const mouse = drafts().find((card) => card.japanese === 'マウス');
  const candidates = await dictionary.lookup(mouse.japanese, mouse.reading, 48);
  for (const patch of [{ meaning: 'mouse' }, { meaning: '' }, { reading: 'ほん' },
    { visible: false }, { confidence: 0.8 }, { confidence: NaN }, { confidence: 2 }, { chinese: '苹果' }]) {
    assert.equal(directCandidate({ ...mouse, ...patch }, candidates), null, JSON.stringify(patch));
  }
  assert.equal(reviewedCandidate({ japanese: '本', chinese: '牙刷' }, await dictionary.lookup('本')), null);
  assert.equal(reviewedCandidate({ japanese: '本', chinese: '冰箱', meaning: 'refrigerator' }, await dictionary.lookup('本')), null);
  assert.equal(directCandidate({ ...mouse, japanese: '別物', reading: mouse.reading }, candidates), null);
  assert.equal(parseObjects({ objects: [{ ...mouse, visible: false }] }, { draft: true }).length, 0);
});

test('duplicate detections keep the clearer reading and remain ordered by the photo', () => {
  const first = { ...fixture.objects[0], visible: true, confidence: 0.75, x: 0.8, reading: 'ほん' };
  const cards = parseObjects({ objects: [first, { ...first, reading: 'れいぞうこ', confidence: 0.99 }] }, { draft: true });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].reading, 'れいぞうこ');
});

test('a complete high-confidence unlisted word stays explicitly AI-sourced instead of inventing a dictionary match', async () => {
  const dictionary = { info: { edition: 'test' }, lookup: async () => [] };
  const [card] = await resolveLearningCards([{ id: 'a', japanese: 'リユーザブルマグ', reading: 'りゆーざぶるまぐ',
    chinese: '可重复使用的杯子', meaning: 'reusable mug', objectDescription: '带盖和把手的杯子', visible: true, confidence: 0.98 }], dictionary,
    () => assert.fail('Complete AI result should not be generated twice'));
  assert.equal(card.dictionaryStatus, 'ai');
  assert.equal(card.dictionaryEntryId, '');
  assert.equal(card.romaji, 'riyūzaburumagu');
});

test('repeated lookups avoid shard reloads and callers cannot corrupt cached candidates', async () => {
  const dictionary = createBundledDictionary();
  const cards = drafts();
  for (const card of cards) await dictionary.lookup(card.japanese);
  const loads = dictionary.stats().loads;
  const first = await dictionary.lookup(cards[0].japanese);
  first[0].reading = 'wrong'; first[0].pos.length = 0;
  for (const card of cards) assert.equal((await dictionary.lookup(card.japanese, card.reading))[0].reading, card.reading);
  assert.equal(dictionary.stats().loads, loads);
  assert(dictionary.stats().cachedLookups <= 64);
  dictionary.clear();
  assert.equal(dictionary.stats().cachedLookups, 0);
});

test('cancelling audio leaves background vision alive, while cancelling recognition blocks late updates', async (context) => {
  const original = globalThis.LanguageModel;
  let release; let entered;
  const pending = new Promise((resolve) => { entered = resolve; });
  globalThis.LanguageModel = { availability: async () => 'available', create: async () => ({
    destroy() {}, prompt() { entered(); return new Promise((resolve) => { release = resolve; }); },
  }) };
  context.after(() => { if (original) globalThis.LanguageModel = original; else delete globalThis.LanguageModel; });
  const services = createServices({ ...config, dictionary: createBundledDictionary() }, { arrayBufferToBase64: () => 'cGhvdG8=' });
  context.after(() => services.dispose());
  const work = services.identify(new Blob(['photo']));
  await pending;
  services.cancelAudio();
  release(JSON.stringify({ objects: [{ ...fixture.objects[0], confidence: 0.98, visible: true }] }));
  assert.equal((await work)[0].dictionaryStatus, 'matched');
  const second = services.identify(new Blob(['photo']));
  await new Promise((resolve) => setImmediate(resolve));
  services.cancelRecognition();
  release(JSON.stringify({ objects: [] }));
  await assert.rejects(second, Cancelled);
});

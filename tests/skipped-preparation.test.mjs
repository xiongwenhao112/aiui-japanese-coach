import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareScene, AUDIO_CACHE_LIMIT } from '../modules/preparation.js';
import { WORDS } from '../modules/words.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
const confirmed = index => ({ ...WORDS[index], id: `skip-test-${index}`, dictionaryStatus: 'matched' });
const pending = index => ({ ...confirmed(index), reading: '待核对', dictionaryStatus: 'pending' });
const skipped = index => ({ ...pending(index), dictionaryStatus: 'skipped', verificationIssue: 'unresolved' });

test('terminal incremental skip removes an earlier pending card and a late pending result cannot revive it', async () => {
  const frames = []; let audioCalls = 0;
  const result = await prepareScene({
    identify: async (_phase, publish) => {
      publish([pending(0)]);
      publish([skipped(0)]);
      publish([pending(0)]);
      return [pending(0)];
    },
    prepareAudio: async () => { audioCalls++; },
    onCards: cards => frames.push(cards),
  });
  assert.equal(frames[0][0].dictionaryStatus, 'pending');
  assert.ok(frames.slice(1).every(cards => cards.length === 0));
  assert.deepEqual(result, []);
  assert.equal(audioCalls, 0);
});

test('a queued card skipped before its turn does not download and does not block the next surviving card', async () => {
  const firstStarted = Promise.withResolvers(), releaseFirst = Promise.withResolvers();
  const calls = [];
  const work = prepareScene({ concurrency: 1,
    identify: async (_phase, publish) => {
      publish([confirmed(0), confirmed(1), confirmed(2)]);
      await firstStarted.promise;
      publish([skipped(1)]);
      return [confirmed(0), skipped(1), confirmed(2)];
    },
    prepareAudio: async card => {
      calls.push(card.id);
      if (card.id === confirmed(0).id) { firstStarted.resolve(); await releaseFirst.promise; }
    },
  });
  await flush();
  assert.deepEqual(calls, [confirmed(0).id]);
  releaseFirst.resolve();
  const result = await work;
  assert.deepEqual(calls, [confirmed(0).id, confirmed(2).id]);
  assert.deepEqual(result.map(card => card.id), calls);
  assert.ok(result.every(card => card.loadState === 'ready'));
});

test('all-skipped snapshots do not trigger entry even when the entry deadline passes before identification settles', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const identifyFinished = Promise.withResolvers();
  let entered = 0, audioCalls = 0;
  const work = prepareScene({ entryTimeoutMs: 45, timeoutMs: 750, recognitionTimeoutMs: 450, preparationTimeoutMs: 300,
    identify: async (_phase, publish) => { publish([skipped(0), skipped(1)]); await identifyFinished.promise; return [skipped(0), skipped(1)]; },
    onEnter: () => { entered++; }, prepareAudio: async () => { audioCalls++; },
  });
  await flush(); t.mock.timers.tick(50); await flush();
  assert.equal(entered, 0); assert.equal(audioCalls, 0);
  identifyFinished.resolve();
  assert.deepEqual(await work, []);
  assert.equal(entered, 0);
});

test('initial skipped objects consume no visible preload slots and only the first twenty surviving cards prepare', async () => {
  const initial = [...Array.from({ length: 7 }, (_, index) => skipped(index)),
    ...Array.from({ length: 25 }, (_, index) => confirmed(index + 7))];
  const calls = [], cached = new Set();
  const result = await prepareScene({ concurrency: 3,
    identify: async (_phase, publish) => { publish(initial); return initial; },
    isAudioReady: card => cached.has(card.id),
    prepareAudio: async card => { calls.push(card.id); cached.add(card.id); },
  });
  assert.equal(result.length, 25);
  assert.equal(calls.length, AUDIO_CACHE_LIMIT);
  assert.deepEqual(calls, initial.slice(7, 7 + AUDIO_CACHE_LIMIT).map(card => card.id));
  assert.equal(result.filter(card => card.loadState === 'ready').length, AUDIO_CACHE_LIMIT);
  assert.ok(result.slice(AUDIO_CACHE_LIMIT).every(card => card.loadIssue === 'deferred'));
});

test('an audio error carrying terminal skipped identity defeats later matched snapshots without a replacement download', async () => {
  const skipObserved = Promise.withResolvers();
  let sawCard = false, calls = 0;
  const frames = [];
  const work = prepareScene({
    identify: async (_phase, publish) => {
      publish([confirmed(0)]);
      await skipObserved.promise;
      publish([confirmed(0)]);
      return [confirmed(0)];
    },
    prepareAudio: async () => { calls++; throw Object.assign(new Error('词义无法确定'), { card: skipped(0) }); },
    onCards: cards => {
      frames.push(cards);
      if (cards.length) sawCard = true;
      if (sawCard && !cards.length) skipObserved.resolve();
    },
  });
  const result = await work;
  const firstEmpty = frames.findIndex(cards => cards.length === 0);
  assert.ok(firstEmpty > 0);
  assert.ok(frames.slice(firstEmpty).every(cards => cards.length === 0));
  assert.deepEqual(result, []);
  assert.equal(calls, 1);
});

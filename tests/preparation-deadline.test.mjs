import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareScene } from '../modules/preparation.js';
import { WORDS } from '../modules/words.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const confirmed = (index = 0) => ({ ...WORDS[index], dictionaryStatus: 'matched' });
const draft = (index = 0) => ({ ...confirmed(index), dictionaryStatus: 'pending', reading: '待核对',
  pronunciationNote: '正在核对，可以先学习其他词卡' });
const never = () => new Promise(() => {});
function clock(t) { t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 }); }

test('41.3-second vision leaves an independent preparation window instead of cancelling verification at 45 seconds', async (t) => {
  clock(t);
  const lexical = Promise.withResolvers();
  let publish, phase, settled = false, cancelled = 0;
  const audio = [];
  const work = prepareScene({
    identify: (onPhase, update) => { phase = onPhase; publish = update; return lexical.promise; },
    prepareAudio: async (card) => { audio.push(card.id); },
    cancelIdentify: () => { cancelled++; },
  }).then((cards) => { settled = true; return cards; });
  await flush();
  t.mock.timers.tick(41300);
  publish(Array.from({ length: 8 }, (_, i) => draft(i)));
  phase('verifying');
  publish(Array.from({ length: 8 }, (_, i) => i < 3 ? confirmed(i) : draft(i)));
  await flush();
  assert.equal(audio.length, 3);
  t.mock.timers.tick(3700); await flush();
  assert.equal(settled, false, 'The old 45-second scene cutoff must not abort the remaining five lexical checks');
  assert.equal(cancelled, 0);
  t.mock.timers.tick(3000);
  lexical.resolve(Array.from({ length: 8 }, (_, i) => confirmed(i)));
  const cards = await work;
  assert.equal(Date.now(), 48000);
  assert.equal(cards.filter((card) => card.loadState === 'ready').length, 8);
  assert.equal(audio.length, 8);
  assert.equal(cancelled, 1);
});

test('stalled vision has its own bounded timeout; empty updates and phases cannot extend it', async (t) => {
  clock(t);
  let publish, phase, cancelled = 0;
  const work = prepareScene({ identify: (onPhase, update) => { phase = onPhase; publish = update; return never(); },
    prepareAudio: never, cancelIdentify: () => { cancelled++; } });
  const rejected = assert.rejects(work, { code: 'RECOGNITION_TIMEOUT' });
  await flush();
  t.mock.timers.tick(44000); publish([]); phase('verifying'); phase('repairing');
  t.mock.timers.tick(1000); await rejected;
  assert.equal(cancelled, 1);
});

test('the first draft starts a fixed preparation deadline that repeated updates and repairs cannot renew', async (t) => {
  clock(t);
  let publish, phase, settled = false, cancelled = 0;
  const work = prepareScene({ identify: (onPhase, update) => { phase = onPhase; publish = update; return never(); },
    prepareAudio: never, cancelIdentify: () => { cancelled++; } }).then((cards) => { settled = true; return cards; });
  await flush();
  t.mock.timers.tick(10000); publish([draft()]);
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(5000); phase('repairing'); publish([draft()]); await flush();
    assert.equal(settled, false);
  }
  t.mock.timers.tick(4999); publish([draft()]); await flush();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  const [card] = await work;
  assert.equal(Date.now(), 40000);
  assert.equal(card.loadState, 'failed');
  assert.equal(card.loadIssue, 'word-deferred');
  assert.equal(card.verificationIssue, 'verification-incomplete');
  assert.equal(card.loadError, '核对未完成，点选继续。');
  assert.equal(card.pronunciationNote, '核对未完成，点选继续。');
  assert.equal(cancelled, 1);
});

test('absolute scene budget wins even when the preparation phase could continue longer', async (t) => {
  clock(t);
  let publish, settled = false;
  const work = prepareScene({ timeoutMs: 50000,
    identify: (_phase, update) => { publish = update; return never(); }, prepareAudio: never,
  }).then((cards) => { settled = true; return cards; });
  await flush();
  t.mock.timers.tick(40000); publish([draft()]);
  t.mock.timers.tick(9999); await flush(); assert.equal(settled, false);
  t.mock.timers.tick(1);
  assert.equal((await work)[0].loadIssue, 'word-deferred');
  assert.equal(Date.now(), 50000);
});

test('an empty incremental update preserves the draft at the preparation deadline; an empty scene still rejects', async (t) => {
  clock(t);
  let publish, cancelled = 0;
  const frames = [];
  const preparation = prepareScene({ identify: (_phase, update) => { publish = update; return never(); },
    prepareAudio: never, onCards: (cards) => frames.push(cards), cancelIdentify: () => { cancelled++; } });
  await flush(); publish([draft()]); publish([]);
  assert.equal(frames.at(-1).length, 1, 'An empty partial frame must not erase an already recognized draft');
  t.mock.timers.tick(30000);
  const [card] = await preparation;
  assert.equal(card.id, draft().id);
  assert.equal(card.loadState, 'failed');
  assert.equal(card.loadIssue, 'word-deferred');
  assert.equal(card.verificationIssue, 'verification-incomplete');
  assert.equal(card.loadError, '核对未完成，点选继续。');
  assert.equal(cancelled, 1, 'The preparation deadline must still stop the unfinished recognition work');
  const absolute = prepareScene({ timeoutMs: 15, identify: never, prepareAudio: never });
  const sceneRejected = assert.rejects(absolute, { code: 'SCENE_TIMEOUT' });
  await flush(); t.mock.timers.tick(15); await sceneRejected;
});

test('deadline labels only unfinished drafts as deferred, preserving real word and audio failures', async (t) => {
  clock(t);
  const uncertain = { ...draft(1), dictionaryStatus: 'uncertain', verificationIssue: 'dictionary-network',
    pronunciationNote: '在线查词连接失败，请检查网络后重试。' };
  const frames = [];
  let publish, phase, cancelled = 0;
  const lexical = Promise.withResolvers();
  const stalledAudio = Promise.withResolvers();
  const work = prepareScene({ timeoutMs: 100, itemTimeoutMs: 200,
    identify: (onPhase, update) => {
      phase = onPhase; publish = update; publish([draft(), uncertain, confirmed(2), confirmed(3)]);
      return lexical.promise;
    },
    prepareAudio: () => stalledAudio.promise,
    onCards: (cards) => frames.push(cards), cancelIdentify: () => { cancelled++; },
  });
  await flush(); t.mock.timers.tick(100);
  const cards = await work;
  assert.deepEqual(cards.map((card) => card.loadIssue), ['word-deferred', 'word', 'audio', 'deferred']);
  assert.equal(cards[1].verificationIssue, 'dictionary-network');
  assert.equal(cards[1].pronunciationNote, uncertain.pronunciationNote);
  assert.equal(cards[1].loadError, uncertain.pronunciationNote);
  const frameCount = frames.length;
  publish([confirmed()]); phase('repairing'); lexical.resolve([confirmed()]); stalledAudio.resolve();
  await flush(); t.mock.timers.tick(100000); await flush();
  assert.equal(frames.length, frameCount, 'Late lexical/audio completion must not overwrite the final snapshot');
  assert.equal(cancelled, 1);
});

test('a lexical exception leaves pending cards continuable without overwriting a genuine uncertain result', async (t) => {
  clock(t);
  const uncertain = { ...draft(1), dictionaryStatus: 'uncertain', verificationIssue: 'unresolved',
    pronunciationNote: '词义尚未确认，点选重新核对' };
  const result = await prepareScene({ identify: async (_phase, publish) => {
    publish([draft(), uncertain]); throw new Error('核对连接中断');
  }, prepareAudio: never });
  assert.equal(result[0].loadIssue, 'word-deferred');
  assert.equal(result[0].verificationIssue, 'verification-incomplete');
  assert.equal(result[1].loadIssue, 'word');
  assert.equal(result[1].verificationIssue, 'unresolved');
  assert.equal(result[1].loadError, uncertain.pronunciationNote);
});

test('user cancellation stops both deadlines and ignores later identification and audio updates', async (t) => {
  clock(t);
  const controller = new AbortController(), lexical = Promise.withResolvers(), audio = Promise.withResolvers();
  const frames = [], phases = [];
  let publish, phase, cancelled = 0;
  const work = prepareScene({ signal: controller.signal,
    identify: (onPhase, update) => { phase = onPhase; publish = update; publish([confirmed(), draft(1)]); return lexical.promise; },
    prepareAudio: () => audio.promise,
    onCards: (cards) => frames.push(cards), onPhase: (value) => phases.push(value),
    cancelIdentify: () => { cancelled++; },
  });
  const rejected = assert.rejects(work, { name: 'AbortError' });
  await flush(); controller.abort(); await rejected;
  const counts = [frames.length, phases.length];
  publish([confirmed(1)]); phase('repairing'); lexical.resolve([confirmed(1)]); audio.resolve();
  await flush(); t.mock.timers.tick(100000); await flush();
  assert.deepEqual([frames.length, phases.length], counts);
  assert.equal(cancelled, 1);
});

test('empty recognition and cache-ready cards finish immediately without waiting for either deadline', async (t) => {
  clock(t);
  let audioCalls = 0, cancelled = 0;
  const common = { prepareAudio: async () => { audioCalls++; }, cancelIdentify: () => { cancelled++; } };
  assert.deepEqual(await prepareScene({ ...common, identify: async () => [] }), []);
  const cards = await prepareScene({ ...common, identify: async () => [confirmed()], isAudioReady: () => true });
  assert.equal(cards[0].loadState, 'ready');
  assert.equal(Date.now(), 0);
  assert.equal(audioCalls, 0);
  t.mock.timers.tick(100000); await flush();
  assert.equal(cancelled, 2, 'Completed scenes must clean up both timers');
});

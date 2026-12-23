import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPage } from '../modules/page.js';
import { WORDS } from '../modules/words.js';
import config from '../config.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
const ready = (index) => ({ ...WORDS[index], x: index, dictionaryStatus: 'matched', loadState: 'ready' });
const chosen = (index) => ({ ...WORDS[index], x: index, dictionaryStatus: 'matched' });
const ambiguous = (index) => ({ ...WORDS[index], visible: true, meaning: WORDS[index].id, x: index, dictionaryStatus: 'pending', loadState: 'pending', needsChoose: true,
  chooseCandidates: [{ key: `${1000000 + index}:0:0`, japanese: WORDS[index].japanese, reading: WORDS[index].reading,
    romaji: WORDS[index].romaji, glossZh: WORDS[index].chinese, glossEn: WORDS[index].id, posZh: '名词', pos: ['n'], edition: 'test' }] });
function mount(t, overrides, now) {
  const services = { cancel() {}, cancelAudio() {}, cancelRetry() {}, dispose() {}, clearPhoto() {},
    listen: async () => {}, ...overrides };
  const page = createPage(services, undefined, now);
  page.setData = patch => Object.assign(page.data, patch);
  page.onLoad();
  t.after(() => page.onUnload());
  return page;
}

function formalConcurrency(t) {
  const previous = config.preparationConcurrency;
  config.preparationConcurrency = 2;
  t.after(() => {
    if (previous === undefined) delete config.preparationConcurrency;
    else config.preparationConcurrency = previous;
  });
}

test('120 confirmed choices restore photo order and preload only the first twenty positions with two workers', async t => {
  formalConcurrency(t);
  let at = 0, active = 0, maximum = 0;
  const cached = new Set(), prepared = [];
  const page = mount(t, { isAudioReady: card => cached.has(card.id), prepareAudio: async card => {
    prepared.push(card.id); active++; maximum = Math.max(maximum, active);
    await flush(); cached.add(card.id); active--;
  } }, () => at);
  const all = Array.from({ length: 120 }, (_, index) => ({ ...ambiguous(index % WORDS.length), id: `object-${index}`, x: index }));
  const queue = [all[119], ...all.slice(0, 119)];
  page._choiceDrafts = []; page._choiceQueue = queue;
  page.startChoose();
  for (let index = 0; index < 120; index++) {
    assert.equal(page.data.screen, 'choose');
    assert.equal(page.data.chooseStep, index + 1);
    assert.equal(page.data.chooseTotal, 120);
    assert.equal(page.data.chooseCurrent.japanese, queue[index].japanese);
    at += 200; await page.confirmChoice();
  }
  assert.equal(maximum, 2);
  assert.deepEqual(prepared, all.slice(0, 20).map(card => card.id), 'confirmation order must not preload the tail instead of the first photo slots');
  assert.deepEqual(page.data.cards.map(card => card.id), all.map(card => card.id));
  assert.equal(page.data.index, 0);
  assert.equal(page.data.indexLabel, '01 / 120');
  assert.equal(page.data.readyCount, 20);
  assert.equal(cached.size, 20);
  assert.equal(page.data.cards.filter(card => card.loadIssue === 'deferred').length, 100);
  assert.equal(page.data.cards[119].dictionaryStatus, 'matched');
  assert.equal(page.data.cards[119].loadError, '这个词的发音尚未准备，轻触加载。');
  page.refreshCards(page.data.cards, 119);
  assert.equal(page.data.indexLabel, '120 / 120');
  assert.deepEqual(page.data.dots.map(dot => dot.index), [115, 116, 117, 118, 119]);
  assert.equal(page._choicePreparation, undefined);
  assert.equal(page._choosing, false);
});

test('mixed confirmed and pending cards reserve their original photo slots in the automatic preload window', async t => {
  const all = Array.from({ length: 120 }, (_, index) => ({ ...chosen(index % WORDS.length), id: `object-${index}`, x: index }));
  const prepared = [];
  const page = mount(t, { prepareAudio: async card => { prepared.push(card.id); } });
  page._choiceDrafts = all.filter((_, index) => ![19, 20, 119].includes(index))
    .map(card => ({ ...card, dictionaryStatus: 'pending', loadState: 'failed', loadIssue: 'word' }));
  page._chosenCards = [all[119], all[20], all[19]];
  await page.finishChoose();
  assert.deepEqual(prepared, ['object-19'], 'unconfirmed earlier slots do not let the 21st or 120th card enter automatic preload');
  assert.equal(page.data.cards.length, 120);
  assert.equal(page.data.cards[19].loadState, 'ready');
  assert.equal(page.data.cards[20].loadIssue, 'deferred');
  assert.equal(page.data.cards[119].loadIssue, 'deferred');
  assert.equal(page.data.cards[0].dictionaryStatus, 'pending');
});

test('120 ambiguous cards enter the reel without forced confirmations and the tail opens exactly one on-demand choice', async t => {
  const all = Array.from({ length: 120 }, (_, index) => ({ ...ambiguous(index % WORDS.length), id: `object-${index}`, x: index }));
  const prepared = [], cached = new Set();
  const page = mount(t, { capture: async () => new Blob(['fixture']), prepareScene: async () => all,
    isAudioReady: card => cached.has(card.id),
    prepareAudio: async card => { prepared.push(card.id); cached.add(card.id); },
  });
  await page.capture();
  assert.equal(page.data.screen, 'cards');
  assert.equal(page.data.cards.length, 120);
  assert(page.data.cards.every(card => card.needsChoose && card.dictionaryStatus === 'pending'));
  assert.equal(page.data.readyCount, 0);
  assert.equal(page.data.notice, '词义待确认的卡片可轻触选择；已就绪的词可听音。');
  assert.deepEqual(prepared, []);
  page.selectCard({ currentTarget: { dataset: { index: 119 } } });
  await page.listen();
  assert.equal(page.data.screen, 'choose');
  assert.equal(page.data.chooseTotal, 1);
  assert.equal(page._choiceQueue[0].id, 'object-119');
  await page.confirmChoice();
  assert.equal(page.data.screen, 'cards');
  assert.equal(page.data.index, 119);
  assert.equal(page.data.indexLabel, '120 / 120');
  assert.equal(page.data.current.dictionaryStatus, 'matched');
  assert.equal(page.data.current.loadState, 'ready');
  assert.equal(page.data.cards.filter(card => card.needsChoose).length, 119);
  assert.deepEqual(prepared, ['object-119']);
  assert.deepEqual(page.data.cards.map(card => card.id), all.map(card => card.id));
});

test('twenty ambiguous cards retain the guided choice entry', async t => {
  const all = Array.from({ length: 20 }, (_, index) => ambiguous(index));
  const page = mount(t, { capture: async () => new Blob(['fixture']), prepareScene: async () => all });
  await page.capture();
  assert.equal(page.data.screen, 'choose');
  assert.equal(page.data.chooseTotal, 20);
  assert.equal(page._choiceQueue.length, 20);
});

test('a pending twenty-fifth choice stays reachable and late audio cannot move the user off the twenty-fourth card', async t => {
  const audio = Promise.withResolvers(), playback = Promise.withResolvers();
  const cards = [...Array.from({ length: 24 }, (_, index) => ready(index)), ambiguous(24)];
  const cached = new Set(cards.slice(4, 24).map(card => card.id));
  const page = mount(t, { isAudioReady: card => cached.has(card.id),
    prepareAudio: async card => {
      await audio.promise;
      if (cached.size >= 20) cached.delete(cached.values().next().value);
      cached.add(card.id);
    },
    listen: (card, phase) => { assert.equal(card.id, WORDS[23].id); phase('playing'); return playback.promise; },
  });
  page.refreshCards(cards, 24); page.setData({ screen: 'cards' });
  assert.equal(page.data.currentStatus, '词义待确认 · 轻触选择');
  await page.listen();
  assert.equal(page.data.screen, 'choose');
  assert.equal(page.data.chooseCurrent.japanese, WORDS[24].japanese);
  assert.equal(page._choiceDrafts.length, 24);
  const confirming = page.confirmChoice(); await flush();
  assert.equal(page.data.screen, 'cards');
  assert.equal(page.data.cards.length, 25);
  assert.equal(page.data.index, 24);
  assert.equal(page.data.current.loadState, 'loading');
  page.previousCard(); const listening = page.listen(); await flush();
  assert.equal(page.data.index, 23); assert.equal(page.data.audioPhase, 'playing');
  const notice = page.data.notice;
  audio.resolve(); await confirming;
  assert.equal(page.data.index, 23); assert.equal(page.data.notice, notice);
  assert.equal(page.data.audioPhase, 'playing');
  assert.equal(page.data.cards[24].dictionaryStatus, 'matched');
  assert.equal(page.data.cards[24].loadState, 'ready');
  playback.resolve(); await listening;
  assert.equal(page.data.cards[23].practiced, true);
  assert.notEqual(page.data.cards[24].practiced, true);
  assert.equal(page.data.listenedCount, 1);
  assert.deepEqual(page.data.cards.map(card => card.id), cards.map(card => card.id));
});

test('one confirmation burst cannot accept the next object, but a new gesture after 200 ms can', async (t) => {
  let time = 0;
  const page = mount(t, { prepareAudio: async () => {} }, () => time);
  page._choiceDrafts = []; page._choiceQueue = [ambiguous(0), ambiguous(1), ambiguous(2)];
  page.startChoose();
  await page.confirmChoice();
  await page.confirmChoice();
  assert.equal(page._chosenCards.length, 1);
  assert.equal(page.data.chooseStep, 2);
  time = 190; await page.confirmChoice();
  time = 300; await page.confirmChoice();
  assert.equal(page._chosenCards.length, 1, 'duplicate reports extend the quiet window');
  time = 500; await page.confirmChoice();
  assert.equal(page._chosenCards.length, 2);
  assert.equal(page.data.chooseStep, 3);
  time = 700; await page.confirmChoice();
  assert.equal(page.data.screen, 'cards');
  assert.equal(page.data.cards.length, 3);
});

test('chosen audio respects two workers and continues the queue after one word fails', async (t) => {
  formalConcurrency(t);
  const requests = new Map(); let active = 0, maximum = 0;
  const page = mount(t, { prepareAudio: card => {
    const request = Promise.withResolvers(); requests.set(card.id, request);
    active++; maximum = Math.max(maximum, active);
    return request.promise.finally(() => { active--; });
  } });
  page._choiceDrafts = []; page._chosenCards = [chosen(0), chosen(1), chosen(2)];
  const completion = page.finishChoose(); await flush();
  assert.equal(requests.size, 2);
  assert.equal(maximum, 2);
  requests.get(WORDS[0].id).reject(new Error('controlled failed word')); await flush();
  assert.equal(requests.size, 3, 'a failed word releases its worker for the queued word');
  assert.equal(maximum, 2);
  requests.get(WORDS[1].id).resolve(); requests.get(WORDS[2].id).resolve(); await completion;
  assert.deepEqual(page.data.cards.map(card => card.loadState), ['failed', 'ready', 'ready']);
});

test('the last confirmation burst cannot turn into an immediate card retry after the view changes', async (t) => {
  let time = 0, retries = 0, plays = 0;
  const audio = Promise.withResolvers(); let signal;
  const page = mount(t, { prepareAudio: (_card, value) => { signal = value; return audio.promise; },
    retryCard: async card => { retries++; return { ...card, loadState: 'ready' }; },
    listen: async () => { plays++; } }, () => time);
  page._choiceDrafts = []; page._choiceQueue = [ambiguous(0)]; page.startChoose();
  const completion = page.confirmChoice(); await flush();
  assert.equal(page.data.screen, 'cards');
  page.onKeyUp({ code: 'Enter', preventDefault() {} }); await flush();
  assert.equal(signal.aborted, false);
  assert.equal(retries, 0);
  assert.equal(plays, 0);
  audio.resolve(); await completion;
  time = 200; await page.playSelected();
  assert.equal(plays, 1, 'a separate gesture immediately after the quiet window is accepted');
});

test('hiding aborts both chosen workers and never starts a queued third word', async (t) => {
  formalConcurrency(t);
  const requests = [];
  const page = mount(t, { prepareAudio: (card, signal) => {
    const request = Promise.withResolvers(); requests.push({ card, signal, ...request }); return request.promise;
  } });
  page._choiceDrafts = []; page._chosenCards = [chosen(0), chosen(1), chosen(2)];
  const completion = page.finishChoose(); await flush();
  assert.equal(requests.length, 2);
  page.onHide(); await completion;
  assert.ok(requests.every(request => request.signal.aborted));
  assert.deepEqual(page.data.cards.map(card => card.loadState), ['failed', 'failed', 'failed']);
  const snapshot = JSON.stringify(page.data);
  requests.forEach(request => request.resolve()); await flush();
  assert.equal(requests.length, 2);
  assert.equal(JSON.stringify(page.data), snapshot);
});

test('late chosen audio preserves the selected card and its active playback notice', async (t) => {
  const audio = Promise.withResolvers(), playback = Promise.withResolvers();
  const page = mount(t, { prepareAudio: () => audio.promise,
    listen: (_card, phase) => { phase('playing'); return playback.promise; } });
  page._choiceDrafts = [ready(0)]; page._chosenCards = [chosen(1)]; page._choiceReturnId = WORDS[1].id;
  const completion = page.finishChoose(); await flush();
  page.previousCard(); const listening = page.listen(); await flush();
  const notice = page.data.notice;
  assert.equal(page.data.audioPhase, 'playing');
  audio.resolve(); await completion;
  assert.equal(page.data.current.id, WORDS[0].id);
  assert.equal(page.data.audioPhase, 'playing');
  assert.equal(page.data.notice, notice);
  playback.resolve(); await listening;
});

test('batch choice completion never changes a card the user selected while audio was preparing', async (t) => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const page = mount(t, { prepareAudio: card => card.id === WORDS[1].id ? first.promise : second.promise });
  page._choiceDrafts = [ready(0)]; page._chosenCards = [chosen(1), chosen(2)];
  const completion = page.finishChoose(); await flush();
  page.selectCard({ currentTarget: { dataset: { index: 2 } } });
  first.resolve(); await flush();
  assert.equal(page.data.current.id, WORDS[2].id);
  second.resolve(); await completion;
  assert.equal(page.data.current.id, WORDS[2].id);
});

test('hiding aborts chosen-audio preparation and ignores a provider that resolves after cancellation', async (t) => {
  const audio = Promise.withResolvers(); let signal;
  const page = mount(t, { prepareAudio: (_card, value) => { signal = value; return audio.promise; } });
  page._choiceDrafts = []; page._chosenCards = [chosen(1)];
  const completion = page.finishChoose(); await flush();
  assert.equal(signal.aborted, false);
  page.onHide(); await completion;
  assert.equal(signal.aborted, true);
  assert.equal(page._choicePreparation, undefined);
  const state = JSON.stringify(page.data);
  audio.resolve(); await flush();
  assert.equal(JSON.stringify(page.data), state);
  assert.equal(page.data.current.loadState, 'failed');
});

test('a stuck chosen-audio request settles at its fixed word deadline and aborts its child signal', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  const page = mount(t, { prepareAudio: (_card, value) => { signal = value; return new Promise(() => {}); } });
  page._choiceDrafts = []; page._chosenCards = [chosen(1)];
  const completion = page.finishChoose(); await flush();
  t.mock.timers.tick(config.wordPreparationTimeoutMs + 1); await completion;
  assert.equal(signal.aborted, true);
  assert.equal(page.data.current.loadState, 'failed');
  assert.equal(page._choicePreparation, undefined);
});

test('a manual retry takes ownership and late chosen audio cannot undo its result', async (t) => {
  const audio = Promise.withResolvers(); let signal;
  const page = mount(t, { prepareAudio: (_card, value) => { signal = value; return audio.promise; },
    retryCard: async card => ({ ...card, japanese: '修正済み', loadState: 'ready' }) });
  page._choiceDrafts = []; page._chosenCards = [chosen(1)]; page._choiceReturnId = WORDS[1].id;
  const completion = page.finishChoose(); await flush();
  await page.listen(); await completion;
  assert.equal(signal.aborted, true);
  assert.equal(page.data.current.japanese, '修正済み');
  assert.equal(page.data.current.practiced, true);
  audio.resolve(); await flush();
  assert.equal(page.data.current.japanese, '修正済み');
  assert.equal(page.data.current.practiced, true);
});

test('a new choice can be confirmed immediately and old completion cannot clear its confirmation owner', async (t) => {
  const first = Promise.withResolvers(), second = Promise.withResolvers(); const signals = [];
  const page = mount(t, { prepareAudio: (card, signal) => {
    signals.push(signal); return card.id === WORDS[1].id ? first.promise : second.promise;
  } });
  page._choiceDrafts = [ready(0), ambiguous(2)]; page._choiceQueue = [ambiguous(1)];
  page.startChoose(); const oldConfirmation = page.confirmChoice(); await flush();
  assert.equal(page._choosing, true);
  page.selectCard({ currentTarget: { dataset: { index: 2 } } });
  await page.listen();
  assert.equal(page.data.screen, 'choose');
  assert.equal(page._choosing, false);
  const newConfirmation = page.confirmChoice(); await flush(); await oldConfirmation;
  assert.equal(signals[0].aborted, true);
  assert.equal(page._choosing, true, 'old confirmation must not unlock the new operation');
  assert.equal(page.data.cards[1].loadState, 'failed', 'cancelled earlier audio must remain retryable, not stuck loading');
  second.resolve(); await newConfirmation;
  assert.equal(page._choosing, false);
  assert.equal(page.data.cards[2].loadState, 'ready');
  first.resolve(); await flush();
  assert.equal(page.data.cards[1].loadState, 'failed');
});

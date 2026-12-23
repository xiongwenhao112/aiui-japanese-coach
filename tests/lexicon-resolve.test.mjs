import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLexiconResolver, cardFromRow, chooseCard } from '../modules/lexicon-resolve.js';
import { createPage } from '../modules/page.js';
import { pronunciationKey } from '../modules/preparation.js';

const row = {
  key: '1476410:0:0', japanese: '箸', reading: 'はし', romaji: 'hashi', posZh: '名词',
  pos: ['n'], glossZh: '筷子', glossEn: 'chopsticks', audio: '64/646b771596fa4543752aaa1269f1cdd67754a646.wav', common: true,
};

test('a lexicon row becomes a complete matched card', () => {
  const card = cardFromRow(row, { id: 'detected-0', x: 0.2, confidence: 0.95 }, '2026-10-18');
  assert.equal(card.japanese, '箸');
  assert.equal(card.reading, 'はし');
  assert.equal(card.chinese, '筷子');
  assert.equal(card.dictionaryStatus, 'matched');
  assert.equal(card.dictionaryCandidate, row.key);
  assert.equal(card.dictionaryEntryId, '1476410');
  assert.equal(card.dictionarySense, 0);
  assert.equal(card.loadState, 'pending');
  assert.equal(card.audioPath, row.audio);
  assert.equal(card.id, 'detected-0');
});

test('Chinese display narrows only to the exact recognized item of the selected sense while retaining complete sources and identity', () => {
  const tape = { ...row, key: '1234567:1:2', japanese: 'テープ', reading: 'てーぷ',
    glossZh: '胶带；磁带；录音带；录像带', glossEn: 'tape', pos: ['n'] };
  const original = JSON.stringify(tape);
  for (const chinese of ['胶带', '磁带', '录音带', '录像带']) {
    const card = cardFromRow(tape, { id: 'detected-0', chinese, x: .3 }, 'test-edition');
    assert.equal(card.chinese, chinese, 'selection is exact, never an unconditional first item');
    assert.equal(card.dictionaryGlossZh, tape.glossZh);
    assert.equal(card.dictionaryGloss, tape.glossEn);
    assert.equal(card.dictionaryCandidate, tape.key);
    assert.equal(card.dictionaryEntryId, '1234567');
    assert.equal(card.dictionarySense, 2);
    assert.equal(card.dictionaryEdition, 'test-edition');
    assert.equal(card.dictionaryStatus, 'matched');
    assert.equal(card.japanese, tape.japanese);
    assert.equal(card.reading, tape.reading);
    assert.equal(card.audioPath, tape.audio);
    assert.equal(pronunciationKey(card), pronunciationKey(cardFromRow(tape, { id: 'detected-0' }, 'test-edition')));
  }
  assert.equal(JSON.stringify(tape), original, 'the source row is never edited');
  assert.equal(cardFromRow({ ...tape, glossZh: ' 胶带 ; 磁带 ' }, { chinese: '胶带' }, 'test').chinese, '胶带');
});

test('Chinese narrowing rejects partial, fuzzy, cross-sense and explanatory-fragment matches', () => {
  for (const chinese of [undefined, null, '', '胶', '透明胶带', '粘贴带', '胶带；磁带']) {
    const card = cardFromRow({ ...row, glossZh: '胶带；磁带' }, { chinese }, 'test');
    assert.equal(card.chinese, '胶带；磁带');
    assert.equal(card.dictionaryGlossZh, '胶带；磁带');
  }
  for (const glossZh of ['胶带、磁带', '胶带/磁带', '胶带（粘贴；包装用）', '胶带；磁带（录音用）', '胶带；；磁带']) {
    assert.equal(cardFromRow({ ...row, glossZh }, { chinese: '胶带' }, 'test').chinese, glossZh);
  }
  const otherSense = { ...row, key: '1234567:0:1', glossZh: '磁带；录音带' };
  const card = cardFromRow(otherSense, { chinese: '胶带', dictionaryGlossZh: '胶带；磁带' }, 'test');
  assert.equal(card.chinese, otherSense.glossZh, 'old or another sense cannot authorize a display item');
  assert.equal(card.dictionaryGlossZh, otherSense.glossZh);
  assert.equal(card.dictionarySense, 1);
});

test('ambiguous choices are capped at three candidates for the glasses screen', () => {
  const card = chooseCard({ id: 'detected-1', x: 0.1 }, [row, { ...row, key: '2' }, { ...row, key: '3' }, { ...row, key: '4' }], '2026-10-18');
  assert.equal(card.needsChoose, true);
  assert.equal(card.chooseCandidates.length, 3);
  assert.equal(card.chooseCandidates[0].edition, '2026-10-18');
});

test('resolver posts the batch and returns edition and results', async () => {
  let seen;
  const resolver = createLexiconResolver({ endpoint: 'https://example.test/v1/resolve' }, async (url, options) => {
    seen = { url, body: JSON.parse(options.body) };
    return { ok: true, status: 200, async json() { return { edition: '2026-10-18', results: [{ id: 'detected-0', status: 'hit', row }] }; } };
  });
  const answer = await resolver.resolve([{ id: 'detected-0', reading: 'はし', japanese: '箸', chinese: '筷子', meaning: 'chopsticks' }]);
  assert.equal(seen.url, 'https://example.test/v1/resolve');
  assert.deepEqual(seen.body.items[0], { id: 'detected-0', reading: 'はし', japanese: '箸', chinese: '筷子', meaning: 'chopsticks' });
  assert.equal(answer.edition, '2026-10-18');
  assert.equal(answer.results[0].row.japanese, '箸');
});

test('resolver is disabled without HTTPS and degrades to null on a failed response', async () => {
  assert.equal(createLexiconResolver({ endpoint: 'http://example.test/v1/resolve' }), null);
  const offline = createLexiconResolver({ endpoint: 'https://example.test/v1/resolve' }, async () => ({ ok: false, status: 503 }));
  assert.equal(await offline.resolve([{ id: 'a', reading: 'はし' }]), null);
});

test('an ambiguous object asks the user before showing any card', async () => {
  const ambiguous = chooseCard({ id: 'detected-0', x: 0, chinese: '筷子' }, [{ ...row, edition: '2026-10-18' }], '2026-10-18');
  const ready = new Set();
  const page = createPage({
    cancel() {}, capture: async () => new Blob(['image']),
    prepareScene: async () => [ambiguous],
    prepareAudio: async card => { ready.add(pronunciationKey(card)); },
    isAudioReady: card => ready.has(pronunciationKey(card)), canPrepareLocally: () => false,
    listen: async () => {}, retryCard: async (card) => card, clearPhoto() {}, dispose() {},
  }, undefined, () => 0, undefined, undefined);
  page.setData = (patch) => Object.assign(page.data, patch);
  page.onLoad();
  await page.capture();
  assert.equal(page.data.screen, 'choose');
  assert.equal(page.data.chooseCandidates.length, 1);
  assert.equal(page.data.chooseCandidates[0].japanese, '箸');
  await page.applyChoice(0);
  assert.equal(page.data.screen, 'cards');
  assert.equal(page.data.cards.length, 1);
  assert.equal(page.data.cards[0].japanese, '箸');
  assert.equal(page.data.cards[0].dictionaryStatus, 'matched');
});

test('user-confirmed tape keeps the chosen sense and audio identity while narrowing its Chinese display', async t => {
  const tape = { ...row, key: '1234567:1:2', japanese: 'テープ', reading: 'てーぷ',
    glossZh: '胶带；磁带；录音带；录像带', glossEn: 'tape' };
  const draft = { id: 'detected-0', x: .2, chinese: '胶带', confidence: .98 };
  const page = mountPage(async () => [chooseCard(draft, [tape], 'test-edition')]);
  t.after(() => page.onUnload());
  await page.capture();
  assert.equal(page.data.screen, 'choose');
  assert.equal(page.data.chooseCurrent.glossZh, tape.glossZh, 'choice evidence remains complete before confirmation');
  await page.applyChoice(0);
  assert.equal(page.data.screen, 'cards');
  const chosen = page.data.cards[0];
  const full = cardFromRow(tape, { id: draft.id, x: draft.x }, 'test-edition');
  assert.equal(chosen.chinese, '胶带');
  for (const field of ['dictionaryGlossZh', 'dictionaryGloss', 'dictionaryCandidate', 'dictionaryEntryId',
    'dictionarySense', 'dictionaryEdition', 'japanese', 'reading', 'audioPath']) {
    assert.deepEqual(chosen[field], full[field], field);
  }
  assert.equal(pronunciationKey(chosen), pronunciationKey(full));
});

test('ambiguity options move left and right like the card reel', async () => {
  const candidates = [
    { ...row, edition: '2026-10-18' },
    { ...row, key: '2', japanese: '橋', glossZh: '桥', edition: '2026-10-18' },
    { ...row, key: '3', japanese: '端', glossZh: '开始；起始', edition: '2026-10-18' },
  ];
  const ambiguous = chooseCard({ id: 'detected-0', x: 0, chinese: 'はし' }, candidates, '2026-10-18');
  const ready = new Set();
  const page = createPage({
    cancel() {}, capture: async () => new Blob(['image']),
    prepareScene: async () => [ambiguous],
    prepareAudio: async card => { ready.add(pronunciationKey(card)); },
    isAudioReady: card => ready.has(pronunciationKey(card)), canPrepareLocally: () => false,
    listen: async () => {}, retryCard: async (card) => card, clearPhoto() {}, dispose() {},
  }, undefined, () => 0, undefined, undefined);
  page.setData = (patch) => Object.assign(page.data, patch);
  page.onLoad();
  await page.capture();
  assert.equal(page.data.chooseLabel, '1 / 3');
  assert.equal(page.data.chooseCurrent.japanese, '箸');
  page.nextChoice();
  assert.equal(page.data.chooseIndex, 1);
  assert.equal(page.data.chooseCurrent.japanese, '橋');
  page.previousChoice();
  assert.equal(page.data.chooseIndex, 0);
  // A temple slide reports several keys: only one step is applied.
  page.moveChoice(1, 'slider');
  page.moveChoice(1, 'slider');
  assert.equal(page.data.chooseIndex, 1);
  await page.confirmChoice();
  assert.equal(page.data.screen, 'cards');
  assert.equal(page.data.cards[0].japanese, '橋');
});

function mountPage(prepareScene) {
  const ready = new Set();
  const page = createPage({
    cancel() {}, capture: async () => new Blob(['image']),
    prepareScene: async (...args) => {
      const cards = await prepareScene(...args);
      for (const card of cards) if (card.loadState === 'ready') ready.add(pronunciationKey(card));
      return cards;
    },
    prepareAudio: async card => { ready.add(pronunciationKey(card)); },
    isAudioReady: card => ready.has(pronunciationKey(card)), canPrepareLocally: () => false,
    listen: async () => {}, retryCard: async (card) => card, clearPhoto() {}, dispose() {},
  }, undefined, () => 0, undefined, undefined);
  page.setData = (patch) => Object.assign(page.data, patch);
  page.onLoad();
  return page;
}

test('a photo mixes dictionary hits, one ambiguity and a resolved miss without losing cards', async () => {
  const hit = cardFromRow(row, { id: 'detected-0', x: 0 }, '2026-10-18');
  hit.loadState = 'ready';
  const miss = cardFromRow({ ...row, key: '3:0:0', japanese: '机', reading: 'つくえ' }, { id: 'detected-2', x: 2 }, '2026-10-18');
  miss.loadState = 'ready';
  const ambiguous = chooseCard({ id: 'detected-1', x: 1, chinese: 'はし' }, [row, { ...row, key: '2', japanese: '橋' }], '2026-10-18');
  const page = mountPage(async () => [hit, ambiguous, miss]);
  await page.capture();
  assert.equal(page.data.screen, 'choose');
  assert.equal(page.data.cards.length, 2);
  await page.applyChoice(0);
  assert.equal(page.data.screen, 'cards');
  assert.equal(page.data.cards.length, 3);
  assert.deepEqual(page.data.cards.map((card) => card.id), ['detected-0', 'detected-1', 'detected-2']);
});

test('a double tap cannot confirm two candidates', async () => {
  const ambiguous = chooseCard({ id: 'detected-1', x: 0 }, [row, { ...row, key: '2', japanese: '橋' }], '2026-10-18');
  const page = mountPage(async () => [ambiguous]);
  await page.capture();
  const first = page.applyChoice(0);
  const second = page.applyChoice(1);
  await Promise.all([first, second]);
  assert.equal(page.data.cards.filter((card) => card.id === 'detected-1').length, 1);
  assert.equal(page.data.cards[0].japanese, '箸');
});

test('hiding the page during a choice drops the stale queue', async () => {
  const ambiguous = chooseCard({ id: 'detected-1', x: 0 }, [row], '2026-10-18');
  const page = mountPage(async () => [ambiguous]);
  await page.capture();
  assert.equal(page.data.screen, 'choose');
  page.onHide();
  assert.equal(page.data.screen, 'capture');
  assert.equal(page.data.chooseCandidates.length, 0);
  assert.equal(page._choiceQueue.length, 0);
});

test('audio preparation survives a partial publish that omits an earlier hit', async () => {
  const { prepareScene } = await import('../modules/preparation.js');
  const hit = { ...cardFromRow(row, { id: 'd0', x: 0 }, '2026-10-18') };
  const late = { ...cardFromRow({ ...row, key: '3:0:0', japanese: '机', reading: 'つくえ' }, { id: 'd1', x: 1 }, '2026-10-18') };
  const prepared = [];
  const ready = new Set();
  const result = await prepareScene({
    identify: async (onPhase, onCards) => {
      onCards([hit]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      onCards([late]);           // partial publish without the earlier hit
      return [hit, late];
    },
    prepareAudio: async (card) => { prepared.push(card.id); ready.add(pronunciationKey(card)); return new Uint8Array(44); },
    isAudioReady: card => ready.has(pronunciationKey(card)),
    canPrepareLocally: () => false,
    onCards: () => {},
    signal: new AbortController().signal,
    timeoutMs: 3000, itemTimeoutMs: 500, concurrency: 1,
  });
  assert.ok(prepared.includes('d0'), 'earlier hit must still be prepared');
  assert.deepEqual(result.map((card) => card.loadState), ['ready', 'ready']);
});

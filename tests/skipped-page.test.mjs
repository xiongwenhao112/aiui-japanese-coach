import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPage } from '../modules/page.js';
import { WORDS } from '../modules/words.js';

const flush = () => new Promise(setImmediate);
const ready = (i = 0) => ({ ...WORDS[i], visible: true, meaning: WORDS[i].id,
  dictionaryStatus: 'matched', loadState: 'ready' });
const pending = (i = 0) => ({ ...ready(i), dictionaryStatus: 'uncertain', loadState: 'failed',
  verificationIssue: 'request', reading: '待核对', recognitionReading: WORDS[i].reading });
const skipped = (i = 0) => ({ ...pending(i), dictionaryStatus: 'skipped', verificationIssue: 'unresolved' });
function mount(t, overrides = {}) {
  const calls = { plays: [], retries: [] };
  const services = { cancel() {}, cancelAudio() {}, cancelRetry() {}, clearPhoto() {},
    capture: async () => new Blob(['controlled photo']), prepareScene: async () => [],
    listen: async card => { calls.plays.push(card.id); },
    retryCard: async card => { calls.retries.push(card.id); return ready(0); }, ...overrides };
  const page = createPage(services);
  page.setData = patch => Object.assign(page.data, patch);
  page.onLoad();
  t.after(() => page.onUnload());
  return { page, calls };
}

test('terminal skipped cards are removed before old confirmed preservation and never occupy pagination', t => {
  const { page } = mount(t);
  page.refreshCards([ready(0), { ...ready(1), practiced: true }, ready(2)], 1);
  page.mergeCards([skipped(0), ready(1), skipped(2)]);
  assert.deepEqual(page.data.cards.map(card => card.id), [WORDS[1].id]);
  assert.equal(page.data.current.practiced, true);
  assert.equal(page.data.index, 0);
  assert.equal(page.data.indexLabel, '01 / 01');
  assert.equal(page.data.dots.length, 1);
});

test('a completed mixed scene presents only successful cards', async t => {
  const { page } = mount(t, { prepareScene: async () => [ready(0), skipped(1), ready(2)] });
  await page.capture();
  assert.equal(page.data.screen, 'cards');
  assert.deepEqual(page.data.cards.map(card => card.id), [WORDS[0].id, WORDS[2].id]);
  assert.equal(page.data.readyCount, 2);
});

test('an entirely skipped scene returns to the camera with no automatic second capture', async t => {
  let photos = 0;
  const { page } = mount(t, { capture: async () => { photos++; return new Blob(['photo']); },
    prepareScene: async () => [skipped(0)] });
  await page.capture();
  assert.equal(page.data.screen, 'capture');
  assert.equal(page.data.capturePhase, 'camera');
  assert.equal(page.data.cards.length, 0);
  assert.equal(page.data.notice, '这张照片暂未找到适合学习的物品，请换个角度拍摄。');
  assert.equal(page.data.noticeError, false);
  assert.equal(page._loadingTimer, undefined);
  assert.equal(page._photoReleased, true);
  page.shootPhoto();
  assert.equal(photos, 1, 'tail tap remains inside the shutter quiet window');
});

test('all skipped after early entry closes empty reel and return dialog', async t => {
  const completion = Promise.withResolvers();
  let publish, enter;
  const { page } = mount(t, { prepareScene: async (_photo, _phase, onCards, onEnter) => {
    publish = onCards; enter = onEnter; return completion.promise;
  } });
  const work = page.capture(); await flush();
  enter([pending(0)]);
  assert.equal(page.data.screen, 'cards');
  page.back(); assert.equal(page.data.confirmBack, true);
  publish([skipped(0)]);
  assert.equal(page.data.screen, 'capture');
  assert.equal(page.data.capturePhase, 'verifying');
  assert.equal(page.data.confirmBack, false);
  completion.resolve([skipped(0)]); await work;
  assert.equal(page.data.capturePhase, 'camera');
  assert.equal(page._loadingTimer, undefined);
});

test('a later successful batch restores cards after an empty intermediate result', async t => {
  const completion = Promise.withResolvers();
  let publish, enter;
  const { page } = mount(t, { prepareScene: async (_photo, _phase, onCards, onEnter) => {
    publish = onCards; enter = onEnter; return completion.promise;
  } });
  const work = page.capture(); await flush(); enter([pending(0)]);
  publish([skipped(0)]);
  publish([skipped(0), ready(1)]);
  assert.equal(page.data.screen, 'cards');
  assert.equal(page.data.current.id, WORDS[1].id);
  completion.resolve([skipped(0), ready(1)]); await work;
  assert.equal(page.data.screen, 'cards');
  assert.equal(page._loadingTimer, undefined);
});

for (const useError of [false, true]) test(`single-card terminal retry removes only that card (error=${useError})`, async t => {
  const { page, calls } = mount(t, { retryCard: async () => {
    if (useError) throw Object.assign(new Error('缺少完整识物信息'), { card: skipped(1) });
    return skipped(1);
  } });
  page.refreshCards([{ ...ready(0), practiced: true }, pending(1), ready(2)], 1);
  page.setData({ screen: 'cards' });
  await page.listen();
  assert.deepEqual(page.data.cards.map(card => card.id), [WORDS[0].id, WORDS[2].id]);
  assert.equal(page.data.cards[0].practiced, true);
  assert.equal(page.data.current.id, WORDS[2].id);
  assert.equal(page.data.audioPhase, 'idle');
  assert.deepEqual(calls.plays, [], 'never auto-play the adjacent card');
});

test('last-card terminal retry returns to camera and clears loading', async t => {
  const { page, calls } = mount(t, { retryCard: async () => skipped(0) });
  page.refreshCards([pending(0)]); page.setData({ screen: 'cards' });
  await page.listen();
  assert.equal(page.data.capturePhase, 'camera');
  assert.equal(page.data.cards.length, 0);
  assert.equal(page.data.audioPhase, 'idle');
  assert.deepEqual(calls.plays, []);
});

test('technical failures retain a retry entry without exposing the old pending meaning label', async t => {
  const { page } = mount(t, { retryCard: async () => { throw new Error('网络连接失败'); } });
  page.refreshCards([pending(0)]); page.setData({ screen: 'cards' });
  await page.listen();
  assert.equal(page.data.cards.length, 1);
  assert.equal(page.data.currentStatus, '加载未完成 · 轻触重试');
  assert.equal(page.data.currentLines.reading[0].text, '暂未加载');
  assert.match(page.data.notice, /网络/);
});

test('a late terminal retry cannot remove another selected card', async t => {
  const completion = Promise.withResolvers();
  const { page } = mount(t, { retryCard: () => completion.promise });
  page.refreshCards([pending(0), ready(1)]); page.setData({ screen: 'cards' });
  const work = page.listen(); await flush();
  page.nextCard(); completion.resolve(skipped(0)); await work;
  assert.equal(page.data.cards.length, 2);
  assert.equal(page.data.current.id, WORDS[1].id);
  assert.equal(page.data.audioPhase, 'idle');
});

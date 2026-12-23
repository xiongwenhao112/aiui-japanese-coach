import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPage } from '../modules/page.js';
import { WORDS, canSpeakCard } from '../modules/words.js';
import { kanaRomaji } from '../modules/pronunciation.js';

const exampleCards = () => WORDS.slice(0, 5).map((word, index) => ({ ...word, visible: true, meaning: word.id, x: index / 5, practiced: false }));
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('a failed second photo stays on camera, keeps its error, and only a fresh deliberate press retries', async (t) => {
  let at = 1000, captures = 0, preparations = 0, cleared = 0;
  const { page } = mount({ capture: () => {
    captures++;
    if (captures === 2) throw new Error('照片读取失败，请重试。');
    return Promise.resolve(new Blob(['photo']));
  }, clearPhoto() { cleared++; }, prepareScene: async () => {
    preparations++;
    return [{ ...WORDS[0], dictionaryStatus: 'matched', loadState: 'ready' }];
  } }, () => at);
  t.after(() => page.onUnload());
  page.homeStart(); at += 500;
  await page.shootPhoto();
  assert.equal(page.data.screen, 'cards');
  page.back(); assert.equal(page.data.confirmBack, true);
  page.acceptBackConfirm(); assert.equal(page.data.capturePhase, 'ready');
  page.homeStart(); at += 500;
  await page.shootPhoto();
  assert.equal(captures, 2);
  assert.equal(preparations, 1, 'a rejected photo never starts recognition');
  assert.equal(page.data.screen, 'capture');
  assert.equal(page.data.capturePhase, 'camera');
  assert.equal(page.data.cards.length, 0, 'cards from the first round are not shown as the new result');
  assert.equal(page.data.notice, '照片读取失败，请重试。');
  assert.equal(page.data.noticeError, true);
  assert.equal(page._photoReleased, true);
  assert.equal(page._loadingTimer, undefined);
  assert.equal(page._captureController, undefined);
  assert.equal(cleared, 2, 'leaving the old round and failing the new photo both release it');
  page.onKeyUp({ code: 'Enter', preventDefault() {} });
  page.captureOrCancel(); page.shootPhoto();
  at += 499; page.captureOrCancel();
  assert.equal(captures, 2, 'the error does not auto-retry and tail events cannot start the camera');
  assert.equal(page.data.noticeError, true);
  at += 1;
  const retry = page.captureOrCancel();
  assert.equal(captures, 3, 'retry invokes the camera before returning to preserve the interaction gate');
  assert.equal(page.data.noticeError, false);
  await retry;
  assert.equal(preparations, 2);
  assert.equal(page.data.screen, 'cards');
});

test('photo deadline leaves a retryable camera and rejects its late result', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const photo = Promise.withResolvers();
  let at = 1000, preparations = 0;
  const { page } = mount({ capture: () => photo.promise, prepareScene: async () => { preparations++; return exampleCards(); } }, () => at);
  t.after(() => page.onUnload());
  const operation = page.capture(); await flush();
  at += 20000; t.mock.timers.tick(20000); await operation;
  assert.equal(page.data.capturePhase, 'camera');
  assert.match(page.data.notice, /拍照等待较久/);
  assert.equal(page.data.noticeError, true);
  assert.equal(page._loadingTimer, undefined);
  photo.resolve(new Blob(['late photo'])); await flush();
  assert.equal(preparations, 0);
  assert.equal(page.data.capturePhase, 'camera');
});

for (const phase of ['recognizing', 'verifying', 'preparing', 'repairing']) {
  test(`${phase} ignores confirmation tails but explicit double tap cancels and isolates late results`, async (t) => {
    let at = 1000, publish, finish, cleared = 0;
    const { page, state } = mount({ clearPhoto() { cleared++; }, prepareScene: (photo, onPhase, onCards) => {
      onPhase(phase); publish = onCards;
      return new Promise((resolve) => { finish = resolve; });
    } }, () => at);
    t.after(() => page.onUnload());
    const operation = page.capture(); await flush();
    assert.equal(page.data.capturePhase, phase);
    const cancelled = state.cancelled;
    let prevented = false;
    page.onKeyUp({ code: 'Enter', preventDefault() { prevented = true; } });
    page.captureOrCancel(); page.captureTap();
    assert.equal(prevented, true);
    assert.equal(page.data.capturePhase, phase);
    assert.equal(state.cancelled, cancelled);
    at += 200; page.captureTap();
    assert.equal(page.data.capturePhase, 'camera');
    assert.equal(state.cancelled, cancelled + 1);
    assert.equal(cleared, 1);
    assert.equal(page._loadingTimer, undefined);
    publish(exampleCards()); finish(exampleCards()); await operation;
    assert.equal(page.data.screen, 'capture');
    assert.equal(page.data.capturePhase, 'camera');
    assert.equal(page.data.cards.length, 0);
  });
}

test('the actual status binding prioritizes errors over camera guidance and failed-card hints', (t) => {
  const source = readFileSync(new URL('../pages/index/index.ink', import.meta.url), 'utf8');
  const expression = source.match(/class="status-text">\{\{([\s\S]*?)\}\}<\/text>/)?.[1];
  assert.ok(expression, 'the status text binding exists');
  const { page } = mount(); t.after(() => page.onUnload());
  const renderStatus = () => new Function(...Object.keys(page.data), `return (${expression});`)(...Object.values(page.data));
  page.setData({ capturePhase: 'camera' });
  assert.equal(renderStatus(), '轻触开始拍照 · 双击返回首页');
  page.setData({ notice: '这张照片暂未找到适合学习的物品，请换个角度拍摄。', noticeError: false });
  assert.equal(renderStatus(), page.data.notice, 'camera guidance must not hide the non-error empty-scene explanation');
  page.showNotice('照片读取失败，请重试。', true);
  assert.equal(renderStatus(), '照片读取失败，请重试。');
  page.setData({ capturePhase: 'recognizing' });
  assert.equal(renderStatus(), '照片读取失败，请重试。');
  page.setData({ screen: 'cards', current: { ...page.data.current, loadState: 'failed' }, currentNote: '旧卡片提示' });
  assert.equal(renderStatus(), '照片读取失败，请重试。');
});

test('errors after a valid photo retain the existing home or partial-card recovery', async (t) => {
  for (const withPartial of [false, true]) {
    const { page } = mount({ prepareScene: async (photo, onPhase, onCards) => {
      if (withPartial) onCards(exampleCards());
      throw new Error('词条服务暂不可用，请重试。');
    } });
    t.after(() => page.onUnload());
    await page.capture();
    assert.equal(page.data.capturePhase, 'ready');
    assert.equal(page.data.screen, withPartial ? 'cards' : 'capture');
    assert.equal(page.data.cards.length, withPartial ? 5 : 0);
    assert.equal(page.data.noticeError, true);
  }
});

test('camera Enter is ignored, Backspace returns to camera, and a late photo cannot interrupt the next capture', async (t) => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  let at = 1000, captures = 0, preparations = 0, cleared = 0, prevented = 0;
  const { page, state } = mount({ capture: () => (++captures === 1 ? first.promise : second.promise),
    clearPhoto() { cleared++; }, prepareScene: async () => { preparations++; return [{ ...WORDS[0], dictionaryStatus: 'matched', loadState: 'ready' }]; } }, () => at);
  t.after(() => page.onUnload());
  page.homeStart(); at = 1500;
  const oldCapture = page.shootPhoto();
  assert.equal(captures, 1, 'camera is invoked synchronously in the user interaction call stack');
  const cancellationCount = state.cancelled;
  page.onKeyUp({ code: 'Enter', preventDefault() { prevented++; } });
  page.captureOrCancel();
  assert.equal(page.data.capturePhase, 'capturing');
  assert.equal(state.cancelled, cancellationCount);
  at = 2130; page.onKeyUp({ code: 'Backspace', preventDefault() { prevented++; } }); await oldCapture;
  assert.equal(prevented, 2);
  assert.equal(page.data.capturePhase, 'camera');
  assert.equal(page._loadingTimer, undefined);
  assert.equal(page._captureController, undefined);
  assert.equal(page._photoReleased, true);
  assert.equal(cleared, 1);
  page.shootPhoto(); assert.equal(captures, 1, 'cancel tail cannot immediately fire another shutter');
  at = 2630; const newCapture = page.shootPhoto();
  first.resolve(new Blob(['old photo'])); await flush();
  assert.equal(page.data.capturePhase, 'capturing');
  assert.equal(preparations, 0);
  second.resolve(new Blob(['new photo'])); await newCapture;
  assert.equal(preparations, 1);
  assert.equal(page.data.screen, 'cards');
});

test('pointer capture taps require two taps, reset between captures, and share cancellation cleanup', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let at = 0, cleared = 0;
  const { page, state } = mount({ capture: () => new Promise(() => {}), clearPhoto() { cleared++; } }, () => at);
  t.after(() => page.onUnload());
  let operation = page.capture(); await flush();
  page.captureTap();
  assert.equal(page.data.capturePhase, 'capturing', 'the first tap at time zero is not a double tap');
  assert.equal(page.data.notice, '');
  at = 300; page.captureTap(); await operation;
  assert.equal(page.data.capturePhase, 'camera');
  assert.equal(page._loadingTimer, undefined);
  assert.equal(cleared, 1);
  const cancellationCount = state.cancelled;
  t.mock.timers.tick(20001); await flush();
  assert.equal(state.cancelled, cancellationCount, 'cancelled capture does not leave a timeout that cancels later work');
  at = 1000; operation = page.capture(); await flush();
  page.captureTap(); at = 1500; page.captureTap();
  assert.equal(page.data.capturePhase, 'capturing', 'separated taps and a previous capture never form a double tap');
  at = 1700; page.captureTap(); await operation;
  assert.equal(page.data.capturePhase, 'camera');
  assert.equal(cleared, 2);
});

test('camera Backspace cancels only the current shutter before a second Backspace returns home', async (t) => {
  const { page } = mount({ capture: () => new Promise(() => {}) });
  t.after(() => page.onUnload());
  const operation = page.capture(); await flush();
  const back = () => page.onKeyUp({ code: 'Backspace', preventDefault() {} });
  back(); await operation; assert.equal(page.data.capturePhase, 'camera');
  back(); assert.equal(page.data.capturePhase, 'ready');
});

test('immediate shutter cancellation consumes a later camera rejection without changing the camera page', async (t) => {
  const camera = Promise.withResolvers();
  const { page } = mount({ capture: () => camera.promise });
  t.after(() => page.onUnload());
  const operation = page.capture();
  page.cancelCapture(); await operation;
  const snapshot = JSON.stringify(page.data);
  camera.reject(new Error('camera provider eventually rejected after cancellation')); await flush();
  assert.equal(JSON.stringify(page.data), snapshot);
});

test('capture guidance remains in the camera phase until the real photo promise resolves', async (t) => {
  const camera=Promise.withResolvers(), preparation=Promise.withResolvers();
  let preparations=0;
  const {page}=mount({capture:()=>camera.promise,prepareScene:async()=>{preparations++;return preparation.promise;}});
  t.after(()=>page.onUnload());
  const operation=page.capture();await flush();
  assert.equal(page.data.capturePhase,'capturing');
  assert.equal(preparations,0);
  camera.resolve(new Blob(['photo']));await flush();
  assert.equal(page.data.capturePhase,'recognizing');
  assert.equal(preparations,1);
  preparation.resolve([]);await operation;
});

test('confirmed audio cache reconciles an old failed card before display or playback without retrying', async (t) => {
  let available=false,retries=0,plays=0;
  const {page}=mount({isAudioReady:()=>available,prepareScene:async()=>[{...WORDS[0],dictionaryStatus:'matched',loadState:'failed'}],
    retryCard:async()=>{retries++;throw Error('Unnecessary retry');},listen:async()=>{plays++;}});
  t.after(()=>page.onUnload());await page.capture();
  assert.equal(page.data.currentStatus,'发音未就绪 · 点选重试');
  available=true;page.refreshCards();
  assert.equal(page.data.current.loadState,'ready');
  assert.equal(page.data.currentStatus,'点选听日语发音');
  await page.listen();
  assert.equal(retries,0);assert.equal(plays,1);
});

test('preparation stays on the loading screen until words and audio finish, then includes failures without a prompt', async (t) => {
  let publish; let finish;
  const ready = { ...WORDS[0], dictionaryStatus: 'matched', loadState: 'ready' };
  const failed = { ...WORDS[1], dictionaryStatus: 'uncertain', loadState: 'failed', reading: '待核对' };
  const { page } = mount({ prepareScene: async (photo, onPhase, onCards) => {
    publish = onCards; onPhase('preparing'); onCards([ready, { ...failed, loadState: 'pending' }]);
    return new Promise((resolve) => { finish = resolve; });
  } });
  t.after(() => page.onUnload());
  const operation = page.capture(); await flush();
  assert.equal(page.data.screen, 'capture');
  assert.equal(page.data.capturePhase, 'preparing');
  assert.equal(page.data.readyCount, 1);
  assert.equal(page.data.loadPercent, 50);
  await page.playSelected();
  assert.equal(page.data.audioPhase, 'idle');
  publish([ready, failed]); finish([ready, failed]); await operation;
  assert.equal(page.data.screen, 'cards');
  assert.equal(page.data.cards.length, 2);
  assert.equal(page.data.readyCount, 1);
  assert.equal(page.data.cards[1].loadState, 'failed');
  assert.equal(page._loadingTimer, undefined);
});

test('entry callback makes cards interactive and background completion preserves selection and heard progress', async (t) => {
  const preparation = Promise.withResolvers();
  let enter, publish;
  const ready = WORDS.slice(0, 2).map((word) => ({ ...word, dictionaryStatus: 'matched', loadState: 'ready' }));
  const { page } = mount({ prepareScene: async (_photo, _phase, onCards, onEnter) => {
    enter = onEnter; publish = onCards; return preparation.promise;
  }, cancelAudio() {} });
  t.after(() => page.onUnload());
  const operation = page.capture(); await flush();
  enter([ready[0], { ...ready[1], loadState: 'pending' }]);
  assert.equal(page.data.screen, 'cards');
  assert.equal(page._loadingTimer, undefined);
  page.nextCard();
  publish(ready);
  await page.listen();
  assert.equal(page.data.current.id, ready[1].id);
  assert.equal(page.data.current.practiced, true);
  preparation.resolve(ready); await operation;
  assert.equal(page.data.current.id, ready[1].id);
  assert.equal(page.data.current.practiced, true);
  assert.equal(page.data.listenedCount, 1);
});

test('a single-card retry takes ownership after entry and cannot be overwritten by old scene results', async (t) => {
  const preparation = Promise.withResolvers(), retry = Promise.withResolvers();
  let enter, publish, stopped = 0;
  const original = { ...WORDS[0], dictionaryStatus: 'matched', loadState: 'pending' };
  const repaired = { ...original, japanese: '修正済み', loadState: 'ready' };
  const { page } = mount({ prepareScene: async (_photo, _phase, onCards, onEnter) => {
    enter = onEnter; publish = onCards; return preparation.promise;
  }, cancelScenePreparation() { stopped++; }, retryCard: () => retry.promise, cancelAudio() {} });
  t.after(() => page.onUnload());
  const operation = page.capture(); await flush(); enter([original]);
  const listening = page.listen(); await flush();
  assert.equal(stopped, 1);
  retry.resolve(repaired); await listening;
  publish([original]); preparation.resolve([original]); await operation;
  assert.equal(page.data.current.japanese, '修正済み');
  assert.equal(page.data.current.loadState, 'ready');
  assert.equal(page.data.current.practiced, true);
});

for (const partialFailure of [false, true]) test(`background completion replaces its own pending notice (${partialFailure ? 'partial failure' : 'all ready'})`, async (t) => {
  const preparation = Promise.withResolvers(); let enter;
  const cards = WORDS.slice(0, 2).map(word => ({ ...word, dictionaryStatus: 'matched', loadState: 'ready' }));
  const { page } = mount({ prepareScene: (_photo, _phase, _publish, onEnter) => { enter = onEnter; return preparation.promise; } });
  t.after(() => page.onUnload());
  const operation = page.capture(); await flush();
  enter([cards[0], { ...cards[1], loadState: 'pending' }]);
  preparation.resolve([cards[0], { ...cards[1], loadState: partialFailure ? 'failed' : 'ready' }]); await operation;
  assert.equal(page.data.current.id, cards[0].id, 'background completion preserves selection');
  assert.equal(page.data.notice, partialFailure ? '未完成的词可点选重试，其他词可直接听音。' : '左右切换词卡 · 轻触听日语发音');
  assert.equal(page.data.noticeError, false);
});

test('background completion does not restore the notice cleared by a card selection', async (t) => {
  const preparation = Promise.withResolvers(); let enter;
  const cards = WORDS.slice(0, 2).map(word => ({ ...word, dictionaryStatus: 'matched', loadState: 'ready' }));
  const { page } = mount({ prepareScene: (_photo, _phase, _publish, onEnter) => { enter = onEnter; return preparation.promise; } });
  t.after(() => page.onUnload());
  const operation = page.capture(); await flush(); enter([cards[0], { ...cards[1], loadState: 'pending' }]);
  page.nextCard(); assert.equal(page.data.notice, '');
  preparation.resolve(cards); await operation;
  assert.equal(page.data.current.id, cards[1].id);
  assert.equal(page.data.notice, '');
});

for (const protectedState of [
  { name: 'active playback', patch: { audioPhase: 'playing', notice: '正在播放「ほん」…' } },
  { name: 'audio starting', patch: { audioPhase: 'starting' } },
  { name: 'return confirmation', patch: { confirmBack: true } },
  { name: 'another screen', patch: { screen: 'sources' } },
  { name: 'user error', patch: { notice: '发音准备失败，点选重试。', noticeError: true } },
  { name: 'later interaction notice', patch: { notice: '已停止。' } },
]) test(`background completion leaves ${protectedState.name} intact`, async (t) => {
  const preparation = Promise.withResolvers(); let enter;
  const ready = { ...WORDS[0], dictionaryStatus: 'matched', loadState: 'ready' };
  const { page } = mount({ prepareScene: (_photo, _phase, _publish, onEnter) => { enter = onEnter; return preparation.promise; } });
  t.after(() => page.onUnload());
  const operation = page.capture(); await flush(); enter([{ ...ready, loadState: 'pending' }]);
  page.setData(protectedState.patch);
  const notice = page.data.notice, error = page.data.noticeError;
  preparation.resolve([ready]); await operation;
  assert.equal(page.data.notice, notice);
  assert.equal(page.data.noticeError, error);
  for (const [key, value] of Object.entries(protectedState.patch)) assert.equal(page.data[key], value);
});

test('a late ambiguity stays on its card until tapped and returns to that card after confirmation', async (t) => {
  const preparation = Promise.withResolvers();
  let enter, publish, stopped = 0;
  const ready = { ...WORDS[0], x: 0, dictionaryStatus: 'matched', loadState: 'ready', practiced: true };
  const ambiguous = { ...WORDS[1], visible: true, meaning: 'cup', x: 1, dictionaryStatus: 'pending', reading: '待核对', loadState: 'pending', needsChoose: true,
    chooseCandidates: [{ key: '1050390:0:0', japanese: 'コップ', reading: 'こっぷ', romaji: 'koppu',
      glossZh: '水杯', glossEn: 'glass (drinking vessel); tumbler', posZh: '名词', pos: ['n'], edition: 'test' }] };
  const { page } = mount({ prepareScene: async (_photo, _phase, onCards, onEnter) => {
    enter = onEnter; publish = onCards; return preparation.promise;
  }, cancelScenePreparation() { stopped++; }, cancelAudio() {}, prepareAudio: async () => {} });
  t.after(() => page.onUnload());
  const operation = page.capture(); await flush(); enter([ready, { ...ambiguous, needsChoose: false }]);
  publish([ready, ambiguous]);
  assert.equal(page.data.screen, 'cards');
  page.nextCard();
  assert.equal(page.data.currentStatus, '词义待确认 · 轻触选择');
  await page.listen();
  assert.equal(page.data.screen, 'choose');
  assert.equal(stopped, 1);
  await page.confirmChoice();
  assert.equal(page.data.screen, 'cards');
  assert.equal(page.data.current.id, ambiguous.id);
  assert.equal(page.data.current.japanese, 'コップ');
  assert.equal(page.data.cards[0].practiced, true);
  publish([ready, ambiguous]); preparation.resolve([ready, ambiguous]); await operation;
  assert.equal(page.data.current.japanese, 'コップ');
  assert.equal(page.data.current.needsChoose, false);
});

test('hiding after entry rejects all late scene updates without changing retained cards', async (t) => {
  const preparation = Promise.withResolvers();
  let enter, publish;
  const ready = { ...WORDS[0], dictionaryStatus: 'matched', loadState: 'ready' };
  const late = { ...WORDS[1], dictionaryStatus: 'matched', loadState: 'ready' };
  const { page } = mount({ prepareScene: async (_photo, _phase, onCards, onEnter) => {
    enter = onEnter; publish = onCards; return preparation.promise;
  } });
  t.after(() => page.onUnload());
  const operation = page.capture(); await flush(); enter([ready]); page.onHide();
  publish([late]); preparation.resolve([late]); await operation;
  assert.equal(page.data.cards[0].id, ready.id);
  assert.equal(page._loadingTimer, undefined);
});

test('retaking after partial results ignores late callbacks and cancellation remains available before first cards', async () => {
  let publish; let finish;
  const { page } = mount({ identify: async (photo, onPhase, onCards) => {
    publish = onCards; return new Promise((resolve) => { finish = resolve; });
  } });
  const capture = page.capture(); await flush();
  assert.equal(page.data.capturePhase, 'recognizing');
  page.captureOrCancel();
  assert.equal(page.data.capturePhase, 'recognizing');
  page.onKeyUp({ code: 'Backspace', preventDefault() {} });
  assert.equal(page.data.capturePhase, 'camera');
  publish(exampleCards()); finish(exampleCards()); await capture;
  assert.equal(page.data.screen, 'capture');
  assert.equal(page.data.cards.length, 0);
  const retry = page.capture(); await flush();
  publish(exampleCards());
  page.retake();
  publish(exampleCards()); finish(exampleCards()); await retry;
  assert.equal(page.data.screen, 'capture');
  assert.equal(page.data.capturePhase, 'ready');
});

test('twenty-five cards advance one at a time and pagination keeps the last card reachable without overcrowding', async (t) => {
  const cards = WORDS.slice(0, 25).map((word, index) => ({ ...word, x: index / 25 }));
  const { page } = mount({ identify: async () => cards });
  t.after(() => page.onUnload());
  assert.equal(page.data.indexLabel, '00 / 00');
  await page.capture();
  assert.equal(page.data.cards.length, 25);
  for (let index = 0; index < 25; index++) {
    assert.equal(page.data.index, index);
    assert.equal(page.data.indexLabel, `${String(index + 1).padStart(2, '0')} / 25`);
    assert.equal(page.data.dots.length, 5);
    assert(page.data.dots.some((dot) => dot.index === index && dot.selected));
    page.nextCard();
  }
  assert.equal(page.data.index, 24);
  assert.equal(page.data.next, null);
  assert.deepEqual(page.data.dots.map(dot => dot.index), [20, 21, 22, 23, 24]);
  page.selectCard({ currentTarget: { dataset: { index: 23 } } });
  assert.equal(page.data.index, 23);
  await page.listen();
  assert.equal(page.data.cards[23].practiced, true);
  for (let index = 23; index >= 0; index--) { assert.equal(page.data.index, index); page.previousCard(); }
  assert.equal(page.data.index, 0);
  assert.equal(page.data.previous, null);
  page.refreshCards([]);
  assert.equal(page.data.indexLabel, '00 / 00');
});

test('twenty-five cards retain learned history after twenty-clip eviction and reload only the selected released clip', async t => {
  const cards = WORDS.slice(0, 25).map((word, x) => ({ ...word, x, dictionaryStatus: 'matched', loadState: 'ready', practiced: x === 0 }));
  const cached = new Set(cards.slice(5).map(card => card.id)), retries = [], plays = [];
  const { page } = mount({ prepareScene: async () => cards, isAudioReady: card => cached.has(card.id),
    retryCard: async card => {
      retries.push(card.id);
      if (cached.size >= 20) cached.delete(cached.values().next().value);
      cached.add(card.id);
      return { ...card, loadState: 'ready', loadError: '', loadIssue: '' };
    }, listen: async card => { assert(cached.has(card.id)); plays.push(card.id); },
  });
  t.after(() => page.onUnload());
  await page.capture();
  assert.equal(page.data.cards.length, 25);
  assert.equal(page.data.readyCount, 20);
  assert.equal(page.data.loadPercent, 80);
  assert.equal(page.data.index, 5, 'entry selects the first clip that remains cached');
  assert.equal(page.data.cards[0].practiced, true, 'eviction does not erase heard history');
  assert.deepEqual(page.data.cards.slice(0, 5).map(card => [card.loadState, card.loadIssue]), Array(5).fill(['failed', 'deferred']));
  page.selectCard({ currentTarget: { dataset: { index: 0 } } });
  assert.equal(page.data.currentNote, '发音缓存已释放，轻触重新加载。');
  assert.equal(page.data.currentStatus, '点选准备日语发音');
  await page.listen();
  assert.deepEqual(retries, [cards[0].id]); assert.deepEqual(plays, [cards[0].id]);
  assert.equal(page.data.index, 0);
  assert.equal(page.data.current.practiced, true);
  assert.equal(page.data.current.loadState, 'ready');
  assert.equal(page.data.cards.length, 25);
  assert.equal(page.data.readyCount, 20);
  assert.equal(page.data.cards[5].loadIssue, 'deferred', 'reloading one clip exposes the next eviction');
  page.selectCard({ currentTarget: { dataset: { index: 24 } } });
  assert.equal(page.data.indexLabel, '25 / 25');
  assert.equal(page.data.current.id, cards[24].id);
  assert.equal(page.data.notice, '', 'switching away clears the previous playback message');
});

test('the twenty-fifth failed card retries in isolation and a late success cannot replace the twenty-fourth selection', async t => {
  const cards = WORDS.slice(0, 25).map((word, x) => ({ ...word, x, dictionaryStatus: 'matched', loadState: x === 24 ? 'failed' : 'ready', practiced: x === 0 }));
  const delivery = Promise.withResolvers(), retries = [], plays = [];
  const { page } = mount({ prepareScene: async () => cards,
    retryCard: card => { retries.push(card.id); return delivery.promise; },
    listen: async card => { plays.push(card.id); },
  });
  t.after(() => page.onUnload());
  await page.capture();
  page.selectCard({ currentTarget: { dataset: { index: 24 } } });
  const retry = page.listen(); await flush();
  assert.equal(page.data.audioPhase, 'preparing');
  page.previousCard();
  assert.equal(page.data.index, 23); assert.equal(page.data.audioPhase, 'idle');
  delivery.resolve({ ...cards[24], loadState: 'ready' }); await retry;
  assert.equal(page.data.current.id, cards[23].id);
  assert.equal(page.data.cards[24].loadState, 'failed');
  assert.equal(page.data.cards[0].practiced, true);
  assert.equal(page.data.listenedCount, 1);
  assert.deepEqual(retries, [cards[24].id]); assert.deepEqual(plays, []);
  page.selectCard({ currentTarget: { dataset: { index: 24 } } });
  await page.listen();
  assert.equal(page.data.indexLabel, '25 / 25');
  assert.equal(page.data.current.practiced, true);
  assert.equal(page.data.cards.length, 25);
  assert.equal(page.data.listenedCount, 2);
  assert.deepEqual(plays, [cards[24].id]);
});

test('120-card navigation only sends selected render state while cache eviction still publishes changed cards', t => {
  const cards = Array.from({ length: 120 }, (_, index) => ({ ...WORDS[index % WORDS.length], id: `object-${index}`,
    x: index, dictionaryStatus: 'matched', loadState: index < 20 ? 'ready' : 'failed', loadIssue: index < 20 ? '' : 'deferred' }));
  const cached = new Set(cards.slice(0, 20).map(card => card.id));
  const { page } = mount({ isAudioReady: card => cached.has(card.id) });
  t.after(() => page.onUnload());
  const patches = [], setData = page.setData;
  page.setData = patch => { patches.push(patch); setData(patch); };
  page.refreshCards(cards); page.setData({ screen: 'cards' });
  const original = page.data.cards;
  patches.length = 0;
  for (let index = 1; index < 120; index++) {
    page.nextCard();
    assert.equal(page.data.index, index);
    assert.equal(page.data.dots.length, 5);
    assert(page.data.dots.some(dot => dot.index === index && dot.selected));
  }
  assert.equal(page.data.indexLabel, '120 / 120');
  assert.equal(page.data.cards, original, 'pure navigation preserves the unchanged array');
  assert.equal(patches.length, 119);
  assert(patches.every(patch => !Object.hasOwn(patch, 'cards') && !Object.hasOwn(patch, 'cardsGrid')));
  assert.equal(Object.hasOwn(page.data, 'cardsGrid'), false);
  cached.delete('object-0'); cached.add('object-119');
  page.refreshCards();
  assert(Object.hasOwn(patches.at(-1), 'cards'), 'a cache state change must still update full card state');
  assert.equal(page.data.current.loadState, 'ready');
  assert.equal(page.data.cards[0].loadIssue, 'deferred');
  assert.equal(page.data.readyCount, 20);
  page.previousCard();
  assert.equal(Object.hasOwn(patches.at(-1), 'cards'), false);
});

test('audio cache presence never promotes a dictionary-unconfirmed card', t => {
  const { page } = mount({ isAudioReady: () => true });
  t.after(() => page.onUnload());
  page.refreshCards([{ ...WORDS[0], visible: true, meaning: 'book', dictionaryStatus: 'pending', loadState: 'failed', loadIssue: 'word' }]);
  assert.equal(page.data.readyCount, 0);
  assert.equal(page.data.current.loadState, 'failed');
  assert.equal(page.data.currentStatus, '加载未完成 · 轻触重试');
});

function mount(overrides = {}, now, dictionary) {
  const state = { cancelled: 0 };
  const services = {
    cancel() { state.cancelled++; }, capture: async () => new Blob(['image']),
    identify: async () => exampleCards(), listen: async () => {}, ...overrides,
    async prepareScene(photo, onPhase, onCards) {
      const finish = (cards) => cards.map((card) => ({ ...card, loadState: canSpeakCard(card) ? 'ready' : 'failed' }));
      return finish(await this.identify(photo, onPhase, (cards) => onCards(finish(cards))));
    },
    async retryCard(card, onPhase) {
      if (!canSpeakCard(card)) {
        if (!this.recheck) throw new Error('该词读音尚未核对，点选可重试。');
        const result = await this.recheck([card], onPhase);
        card = result[0];
        if (!canSpeakCard(card)) throw new Error('该词读音尚未核对，点选可重试。');
      }
      return { ...card, loadState: 'ready' };
    },
    ...(overrides.prepareScene ? { prepareScene: overrides.prepareScene } : {}),
    ...(overrides.retryCard ? { retryCard: overrides.retryCard } : {}),
  };
  const page = createPage(services, undefined, now, undefined, dictionary);
  page.setData = (patch) => Object.assign(page.data, patch);
  page.onLoad();
  return { page, state };
}

test('long readings remain complete, scroll within the card and reach speech without display line breaks', async () => {
  const reading = 'ち'.repeat(40);
  const card = { ...exampleCards()[0], japanese: '仮'.repeat(24), chinese: '中'.repeat(40), reading, romaji: kanaRomaji(reading),
    chinesePronunciation: '齐'.repeat(40), dictionaryStatus: 'matched' };
  let spoken;
  const { page } = mount({ identify: async () => [card, exampleCards()[1]], listen: async (word) => { spoken = word; } });
  await page.capture();
  assert.equal(page.data.extendedCard, true);
  for (const [field, key] of [['japanese', 'japanese'], ['reading', 'reading'], ['romaji', 'romaji'], ['chinese', 'chinese']]) {
    assert.equal(page.data.currentLines[field].map((line) => line.text).join(''), card[key]);
  }
  for (let i = 0; i < 20; i++) page.onKeyUp({ code: 'ArrowDown', preventDefault() {} });
  assert.equal(page.data.index, 0);
  assert.equal(page.data.cardScroll, page.data.cardBodyHeight - page.data.cardViewportHeight);
  for (let i = 0; i < 20; i++) page.onKeyUp({ code: 'ArrowUp', preventDefault() {} });
  assert.equal(page.data.cardScroll, 0);
  await page.listen();
  assert.equal(spoken.reading, reading);
  assert.equal(spoken.romaji, card.romaji);
  page.onKeyUp({ code: 'ArrowRight', preventDefault() {} });
  assert.equal(page.data.index, 1);
  assert.equal(page.data.cardScroll, 0);
  assert.equal(page.data.extendedCard, false);
  page.refreshCards([]);
  assert.equal(page.data.current.japanese, '');
  assert.equal(page.data.currentLines.reading[0].text, '');
});

test('pending dictionary words stay visible but cannot request speech or claim completion', async () => {
  let requests = 0;
  const { page } = mount({ identify: async () => [{ ...exampleCards()[0], dictionaryStatus: 'unmatched', reading: '待核对' }],
    listen: async () => { requests++; } });
  await page.capture();
  assert.equal(page.data.screen, 'cards');
  assert.match(page.data.notice, /未完成/);
  await page.playSelected();
  assert.equal(requests, 0);
  assert.equal(page.data.listenedCount, 0);
  assert.match(page.data.notice, /尚未核对/);
});

test('AI completion is distinguishable from pending words and permits listening', async () => {
  let requests = 0;
  const { page } = mount({ identify: async () => [{ ...exampleCards()[0], dictionaryStatus: 'ai' }],
    listen: async () => { requests++; return { completed: true }; } });
  await page.capture();
  assert.equal(page.data.current.dictionaryStatus, 'ai');
  await page.playSelected();
  assert.equal(requests, 1);
  assert.equal(page.data.listenedCount, 1);
});

test('tapping a pending card rechecks without taking another photo and preserves selection and learned progress', async () => {
  let captures = 0;
  let retries = 0;
  const cards = [{ ...exampleCards()[0], dictionaryStatus: 'matched', practiced: true },
    { ...exampleCards()[1], dictionaryStatus: 'uncertain', reading: '待核对' }];
  const { page } = mount({ capture: async () => { captures++; return new Blob(['image']); },
    identify: async () => cards, recheck: async (current) => {
      retries++;
      return current.map((card) => card.dictionaryStatus === 'uncertain'
        ? { ...card, reading: 'こっぷ', dictionaryStatus: 'matched' } : card);
    } });
  await page.capture();
  page.nextCard();
  assert.equal(page.data.hasPending, true);
  await page.playSelected();
  assert.equal(retries, 1);
  assert.equal(captures, 1);
  assert.equal(page.data.index, 1);
  assert.equal(page.data.capturePhase, 'ready');
  assert.equal(page.data.hasPending, false);
  assert.equal(page.data.cards[0].practiced, true);
});

test('a late verification retry cannot replace the screen after retake', async () => {
  let finish;
  const cards = [{ ...exampleCards()[0], dictionaryStatus: 'uncertain', reading: '待核对' }];
  const { page } = mount({ identify: async () => cards,
    recheck: () => new Promise((resolve) => { finish = resolve; }) });
  await page.capture();
  const retry = page.retryVerification();
  assert.equal(page.data.audioPhase, 'preparing');
  page.retake();
  finish([{ ...cards[0], reading: 'ほん', dictionaryStatus: 'matched' }]);
  await retry;
  assert.equal(page.data.screen, 'capture');
  assert.equal(page.data.capturePhase, 'ready');
  assert.equal(page.data.cards[0].reading, '待核对');
});

test('sources can be opened and closed with confirmation or back without losing the selected card', async () => {
  const { page } = mount();
  await page.capture();
  page.nextCard();
  page.showSources();
  assert.equal(page.data.screen, 'sources');
  page.onKeyUp({ code: 'Enter', preventDefault() {} });
  assert.equal(page.data.screen, 'cards');
  assert.equal(page.data.index, 1);
  page.showSources();
  page.onKeyUp({ code: 'Backspace', preventDefault() {} });
  assert.equal(page.data.screen, 'cards');
});

for (const [nextKey, previousKey] of [['ArrowDown', 'ArrowUp'], ['ArrowRight', 'ArrowLeft']]) {
test(`home ${nextKey}/${previousKey} navigation opens sources without taking a photo`, async (t) => {
  let captures = 0;
  const { page } = mount({ capture: async () => { captures++; return new Blob(['image']); } });
  t.after(() => page.onUnload());
  const key = (code) => {
    let prevented = false;
    page.onKeyUp({ code, preventDefault() { prevented = true; } });
    assert(prevented, `${code} must not also trigger host scrolling or activation`);
  };
  // Temple directions use Up/Down; desktop keys also support Left/Right.
  key(nextKey);
  assert.equal(page.data.homeIndex, 1);
  key(nextKey);
  assert.equal(page.data.homeIndex, 1, 'Repeated direction reports must not toggle the selection');
  key(previousKey);
  assert.equal(page.data.homeIndex, 0);
  key(nextKey);
  assert.equal(page.data.homeIndex, 1);
  key('Enter');
  assert.equal(page.data.screen, 'sources');
  assert.equal(captures, 0);
  key('Enter');
  assert.equal(page.data.screen, 'capture');
  assert.equal(page.data.homeIndex, 0);
  key(previousKey); key('Enter');
  // 开始使用 opens the camera step; the shutter is its own confirmation.
  assert.equal(page.data.capturePhase, 'camera');
  assert.equal(captures, 0);
  page._cameraEnteredAt = -1000;
  await page.shootPhoto();
  await flush();
  assert.equal(captures, 1);
  assert.equal(page.data.screen, 'cards');
});
}

test('capture and keyboard selection play audio on the same card screen', async () => {
  const { page } = mount();
  await page.capture();
  assert.equal(page.data.screen, 'cards');
  assert.equal(page.data.cards.length, 5);
  let prevented = false;
  page.onKeyUp({ code: 'ArrowDown', preventDefault() { prevented = true; } });
  assert(prevented);
  assert.equal(page.data.current.id, 'cup');
  page.onKeyUp({ code: 'Enter', preventDefault() {} });
  await flush();
  assert.equal(page.data.screen, 'cards');
  assert.equal(page.data.audioPhase, 'idle');
  assert.equal(page.data.listenedCount, 1);
  assert.equal(page.data.cards[1].practiced, true);
  page.onUnload();
});

test('permission denial and empty recognition offer retry instead of fake cards', async () => {
  const denied = mount({ capture: async () => { throw Object.assign(new Error('denied'), { name: 'NotAllowedError' }); } }).page;
  await denied.capture();
  assert.equal(denied.data.capturePhase, 'camera');
  assert.match(denied.data.notice, /授权/);
  assert.equal(denied.data.cards.length, 0);
  const empty = mount({ identify: async () => [] }).page;
  await empty.capture();
  assert.equal(empty.data.screen, 'capture');
  assert.equal(empty.data.capturePhase, 'camera');
  assert.match(empty.data.notice, /暂未找到适合学习/);
});

test('late recognition results cannot replace the screen after hide', async () => {
  let deliver;
  const { page } = mount({ identify: () => new Promise((resolve) => { deliver = resolve; }) });
  const pending = page.capture();
  await flush();
  page.onHide();
  deliver(exampleCards());
  await pending;
  assert.equal(page.data.screen, 'capture');
  assert.equal(page.data.cards.length, 0);
});

test('tap during preparation cancels without marking heard, and a later replay completes normally', async () => {
  let finish;
  let requests = 0;
  const { page } = mount({ listen: () => { requests++; return new Promise((resolve) => { finish = resolve; }); } });
  await page.capture();
  const pending = page.playSelected();
  assert.equal(page.data.audioPhase, 'starting');
  page.playSelected();
  assert.equal(requests, 1);
  assert.equal(page.data.listenedCount, 0);
  assert.equal(page.data.audioPhase, 'idle');
  finish(); await pending;
  assert.equal(page.data.listenedCount, 0);
  const repeat = page.playSelected();
  finish(); await repeat;
  assert.equal(page.data.listenedCount, 1);
  assert.equal(page.data.dots[0].practiced, true);
});

test('switching during playback cancels the old card without marking it heard', async () => {
  let finish;
  const { page, state } = mount({ listen: () => new Promise((resolve) => { finish = resolve; }) });
  await page.capture();
  const pending = page.playSelected();
  const before = state.cancelled;
  page.nextCard();
  assert.equal(state.cancelled, before + 1);
  assert.equal(page.data.current.id, 'cup');
  assert.equal(page.data.audioPhase, 'idle');
  finish(); await pending;
  assert.equal(page.data.listenedCount, 0);
  assert.equal(page.data.index, 1);
});

test('playback failures preserve Chinese retry text and do not mark progress', async () => {
  const { page } = mount({ listen: async () => { throw new Error('发音播放失败，请重试。'); } });
  await page.capture(); await page.playSelected();
  assert.equal(page.data.audioPhase, 'idle');
  assert.equal(page.data.listenedCount, 0);
  assert.equal(page.data.notice, '发音播放失败，请重试。');
  assert.equal(page.data.noticeError, true);
});

test('a direct host request permits replay without falsely marking the card as heard', async () => {
  let requests = 0;
  const { page } = mount({ listen: async () => { requests++; return { completed: false }; } });
  await page.capture();
  await page.playSelected();
  assert.equal(page.data.audioPhase, 'idle');
  assert.equal(page.data.current.requested, true);
  assert.equal(page.data.current.practiced, false);
  assert.equal(page.data.listenedCount, 0);
  assert.match(page.data.notice, /已请求朗读/);
  assert.doesNotMatch(page.data.notice, /听完/);
  await page.playSelected();
  assert.equal(requests, 2);
});

test('an English runtime exception during audio gets an audio-specific retry message', async () => {
  const { page } = mount({ listen: async () => { throw new ReferenceError('Missing host API'); } });
  await page.capture();
  await page.playSelected();
  assert.equal(page.data.notice, '发音请求失败，请重试。');
  assert.equal(page.data.audioPhase, 'idle');
  assert.equal(page.data.noticeError, true);
  assert.equal(page.data.listenedCount, 0);
});

test('dot selection validates its index and back returns to the camera', async () => {
  const { page } = mount();
  await page.capture();
  page.selectCard({ currentTarget: { dataset: { index: '4' } } });
  assert.equal(page.data.current.id, 'phone');
  page.selectCard({ currentTarget: { dataset: { index: '99' } } });
  assert.equal(page.data.index, 4);
  // Back on the card page asks first; 取消 is the default.
  page.back();
  assert.equal(page.data.confirmBack, true);
  assert.equal(page.data.confirmIndex, 0);
  assert.equal(page.data.screen, 'cards');
  page.acceptBackConfirm();
  assert.equal(page.data.screen, 'capture');
});

test('one slider burst changes only one card, including duplicate key and button reports', async () => {
  let time = 0;
  const { page } = mount({}, () => time);
  await page.capture();
  const event = () => ({ code: 'ArrowDown', preventDefault() {} });
  page.onKeyUp(event());
  assert.equal(page.data.index, 1);
  time += 25;
  page.onKeyUp(event());
  time += 25;
  page.nextCard();
  assert.equal(page.data.index, 1, 'Repeated reports from a single slide must not skip card 2');
  time += 250;
  page.onKeyUp(event());
  assert.equal(page.data.index, 2, 'A separate slide must advance to card 3');
});

test('direction reports stay merged until quiet and a reversal responds immediately', async () => {
  let time = 0;
  const { page } = mount({}, () => time);
  await page.capture();
  for (let index = 0; index < 8; index++) {
    time += 100;
    page.onKeyUp({ code: index % 2 ? 'ArrowRight' : 'ArrowDown', preventDefault() {} });
  }
  assert.equal(page.data.index, 1, 'A long burst must not advance again after a fixed cooldown');
  time += 10;
  page.previousCard();
  assert.equal(page.data.index, 0);
  time += 10;
  page.nextCard();
  assert.equal(page.data.index, 1);
});

test('separate slides visit every card in order and the navigation guard resets on resume', async () => {
  let time = 0;
  const { page } = mount({}, () => time);
  await page.capture();
  const indices = [page.data.index];
  const next = () => page.onKeyUp({ code: 'ArrowDown', preventDefault() {} });
  const previous = () => page.onKeyUp({ code: 'ArrowUp', preventDefault() {} });
  for (let index = 0; index < 4; index++) {
    next();
    indices.push(page.data.index);
    time += 250;
  }
  assert.deepEqual(indices, [0, 1, 2, 3, 4]);
  next();
  assert.equal(page.data.index, 4);
  previous();
  assert.equal(page.data.index, 3);
  page.onHide();
  page.onShow();
  previous();
  assert.equal(page.data.index, 2, 'The first slide after resume must not be suppressed');
});

test('distinct pointer taps still advance one card per click without a slider burst', async () => {
  const { page } = mount({}, () => 0);
  await page.capture();
  page.nextCard();
  page.nextCard();
  assert.equal(page.data.index, 2);
  page.previousCard();
  assert.equal(page.data.index, 1);
});


test('retry targets only the selected failed word and preserves the other cards and their progress', async () => {
  const cards = [{ ...exampleCards()[0], practiced: true },
    { ...exampleCards()[1], dictionaryStatus: 'uncertain', reading: '待核对' },
    { ...exampleCards()[2], dictionaryStatus: 'uncertain', reading: '待核对' }];
  let targets;
  const { page } = mount({ identify: async () => cards, recheck: async (items) => {
    targets = items.map((item) => item.id);
    return [{ ...items[0], dictionaryStatus: 'matched', reading: 'こっぷ' }];
  } });
  await page.capture(); page.nextCard(); await page.playSelected();
  assert.deepEqual(targets, [cards[1].id]);
  assert.equal(page.data.cards[0].practiced, true);
  assert.equal(page.data.cards[1].loadState, 'ready');
  assert.equal(page.data.cards[2].loadState, 'failed');
  assert.equal(page.data.index, 1);
});

test('leaving a retry cancels it and late success cannot change the newly selected card', async () => {
  const delivery = Promise.withResolvers();
  const { page } = mount({ identify: async () => [{ ...exampleCards()[0], dictionaryStatus: 'uncertain' }, exampleCards()[1]],
    retryCard: () => delivery.promise });
  await page.capture();
  page.selectCard({ currentTarget: { dataset: { index: 0 } } });
  const retry = page.playSelected();
  page.nextCard();
  delivery.resolve({ ...exampleCards()[0], loadState: 'ready' }); await retry;
  assert.equal(page.data.index, 1);
  assert.equal(page.data.cards[0].loadState, 'failed');
  assert.equal(page.data.listenedCount, 0);
  assert.equal(page.data.audioPhase, 'idle');
});

test('entering a prepared scene starts at the first ready word without reordering or dropping failed words', async () => {
  const cards = [
    { ...WORDS[0], visible: true, meaning: 'book', dictionaryStatus: 'uncertain', reading: '待核对', loadState: 'failed' },
    { ...WORDS[1], dictionaryStatus: 'matched', loadState: 'failed' },
    { ...WORDS[2], dictionaryStatus: 'matched', loadState: 'ready' },
  ];
  const { page } = mount({ prepareScene: async () => cards });
  await page.capture();
  assert.equal(page.data.index, 2);
  assert.equal(page.data.currentStatus, '点选听日语发音');
  assert.deepEqual(page.data.cards.map((card) => card.id), cards.map((card) => card.id));
  assert.equal(page.data.readyCount, 1);
  page.previousCard();
  assert.equal(page.data.current.id, cards[1].id);
  assert.equal(page.data.currentStatus, '发音未就绪 · 点选重试');
  page.onUnload();

  const allFailed = mount({ prepareScene: async () => cards.slice(0, 2) }).page;
  await allFailed.capture();
  assert.equal(allFailed.data.index, 0);
  assert.equal(allFailed.data.currentStatus, '加载未完成 · 轻触重试');
  allFailed.onUnload();
});

test('first ready selection uses reconciled audio cache when preparation returned an old failure', async () => {
  const cards = WORDS.slice(0, 2).map((word) => ({ ...word, dictionaryStatus: 'matched', loadState: 'failed' }));
  const { page } = mount({ prepareScene: async () => cards, isAudioReady: (card) => card.id === cards[1].id });
  await page.capture();
  assert.equal(page.data.index, 1);
  assert.equal(page.data.current.loadState, 'ready');
  page.onUnload();
});

test('switching cards clears completed playback and error notices for both slider and dot selection', async () => {
  let fail = false;
  const { page } = mount({ listen: async () => { if (fail) throw new Error('发音播放失败，请重试。'); } });
  await page.capture();
  await page.playSelected();
  assert.match(page.data.notice, /听完/);
  page.nextCard();
  assert.equal(page.data.notice, '');
  assert.equal(page.data.current.practiced, false);
  fail = true;
  await page.playSelected();
  assert.equal(page.data.noticeError, true);
  page.selectCard({ currentTarget: { dataset: { index: 2 } } });
  assert.equal(page.data.notice, '');
  assert.equal(page.data.noticeError, false);
  assert.equal(page.data.currentStatus, '点选听日语发音');
  page.previousCard();
  assert.equal(page.data.currentNote, '发音播放失败，请重试。', 'The failed card retains its own actionable error');
  assert.equal(page.data.notice, '');
  page.nextCard();
  assert.equal(page.data.currentNote, '');
  assert.equal(page.data.noticeError, false);
  page.onUnload();
});

test('after hide releases the photo, unconfirmed cards request retaking while confirmed audio remains retryable', async () => {
  const cards = [
    { ...WORDS[0], dictionaryStatus: 'uncertain', reading: '待核对', loadState: 'failed' },
    { ...WORDS[1], dictionaryStatus: 'matched', loadState: 'failed', loadIssue: 'audio' },
  ];
  let released = 0;
  const retries = [];
  const { page } = mount({
    prepareScene: async () => cards,
    clearPhoto() { released++; },
    retryCard: async (card) => { retries.push(card.id); return { ...card, loadState: 'ready' }; },
  });
  await page.capture();
  page.onHide();
  page.onShow();
  assert.equal(released, 1);
  assert.equal(page.data.currentNeedsPhoto, true);
  assert.equal(page.data.currentStatus, '需要重新拍照确认');
  assert.match(page.data.currentNote, /双击返回重新拍照/);
  await page.playSelected();
  assert.deepEqual(retries, [], 'No request can repair a photo-dependent word after photo release');
  page.nextCard();
  assert.equal(page.data.currentNeedsPhoto, false);
  assert.equal(page.data.currentStatus, '发音未就绪 · 点选重试');
  await page.playSelected();
  assert.deepEqual(retries, [cards[1].id]);
  assert.equal(page.data.current.practiced, true);
  page.onUnload();
});

test('a new photo restores single-word verification after a previous photo was released', async () => {
  const failed = { ...WORDS[0], dictionaryStatus: 'uncertain', reading: '待核对', loadState: 'failed' };
  let retries = 0, scenes = 0;
  const { page } = mount({
    prepareScene: async () => [++scenes === 1 ? failed : { ...failed, visible: true, meaning: 'book' }],
    retryCard: async () => { retries++; return { ...WORDS[0], dictionaryStatus: 'matched', loadState: 'ready' }; },
  });
  await page.capture();
  page.onHide();
  page.onShow();
  await page.playSelected();
  assert.equal(retries, 0);
  page.back();
  await page.capture();
  assert.equal(page.data.currentNeedsPhoto, false);
  await page.playSelected();
  assert.equal(retries, 1);
  assert.equal(page.data.current.practiced, true);
  page.onUnload();
});

test('service errors show a short user action without internal HTTP or speech-stage codes', async () => {
  const card = { ...WORDS[0], dictionaryStatus: 'matched', loadState: 'failed',
    loadError: '语音网络请求失败（S1），请检查手机网络后重试。' };
  const { page } = mount({
    prepareScene: async () => [card],
    retryCard: async () => { throw new Error('发音核验失败（V2，HTTP 503），请重试。'); },
  });
  await page.capture();
  assert.equal(page.data.currentNote, '网络连接不稳定，请检查网络后重试。');
  await page.playSelected();
  assert.equal(page.data.notice, '服务暂不可用，请稍后重试。');
  assert.doesNotMatch(page.data.notice + page.data.currentNote, /HTTP|S1|V2/);
  page.onUnload();

  const permission = mount({ listen: async () => { throw new Error('发音核验权限无效（V2），请检查百炼语音识别权限。'); } }).page;
  await permission.capture();
  await permission.playSelected();
  assert.equal(permission.data.notice, '发音服务配置异常，请联系开发者。');
  assert.doesNotMatch(permission.data.notice, /相机|麦克风|V2/);
  permission.onUnload();

  const wordFailure = mount({
    prepareScene: async () => [{ ...WORDS[0], visible: true, meaning: 'book', dictionaryStatus: 'uncertain', reading: '待核对', loadState: 'failed' }],
    retryCard: async () => { throw new Error('Model response unavailable'); },
  }).page;
  await wordFailure.capture();
  await wordFailure.playSelected();
  assert.equal(wordFailure.data.notice, '词条核对失败，点选重试。');
  wordFailure.onUnload();
});

test('an authoritative dictionary-version rejection replaces a matched card and requests lexical repair', async () => {
  const matched = { ...WORDS[0], visible: true, meaning: 'book', dictionaryStatus: 'matched', dictionaryCandidate: '123:0:0', loadState: 'failed' };
  let repaired;
  const { page } = mount({
    prepareScene: async () => [matched],
    retryCard: async (card) => { repaired = card; return { ...WORDS[0], dictionaryStatus: 'matched', loadState: 'ready' }; },
  });
  await page.capture();
  const uncertain = { ...matched, dictionaryStatus: 'uncertain', reading: '待核对', romaji: '暂缺' };
  page.mergeCards([uncertain]);
  assert.equal(page.data.current.dictionaryStatus, 'matched', 'An unrelated stale partial result must not erase a verified word');
  page.mergeCards([{ ...uncertain, verificationIssue: 'dictionary-version', recognitionReading: matched.reading,
    loadIssue: 'word', loadError: '词条需要重新核对，点选重试。' }]);
  assert.equal(page.data.current.dictionaryStatus, 'uncertain');
  assert.equal(page.data.currentStatus, '加载未完成 · 轻触重试');
  assert.equal(page.data.current.loadIssue, 'word');
  await page.playSelected();
  assert.equal(repaired.dictionaryStatus, 'uncertain');
  assert.equal(repaired.recognitionReading, matched.reading);
  assert.equal(page.data.current.loadState, 'ready');
  page.onUnload();
});


test('pending cards with first-pass text evidence retry after hide releases the photo', async t => {
  for (const evidence of [{ meaning: 'book' }, { objectDescription: '打开的纸质书册' }]) await t.test(Object.keys(evidence)[0], async t => {
    const pending = { ...WORDS[0], ...evidence, visible: true, dictionaryStatus: 'uncertain',
      reading: '待核对', loadState: 'failed' };
    let retries = 0, plays = 0;
    const { page } = mount({ prepareScene: async () => [pending], clearPhoto() {},
      retryCard: async card => { retries++; return { ...card, reading: 'ほん', dictionaryStatus: 'matched', loadState: 'ready' }; },
      listen: async () => { plays++; return { completed: true }; } });
    t.after(() => page.onUnload());
    await page.capture(); page.onHide(); page.onShow();
    assert.equal(page._photoReleased, true);
    assert.equal(page.data.currentNeedsPhoto, false);
    assert.equal(page.data.currentStatus, '加载未完成 · 轻触重试');
    await page.playSelected();
    assert.equal(retries, 1); assert.equal(plays, 1); assert.equal(page.data.current.practiced, true);
  });
});

test('missing or explicitly incomplete evidence cannot retry or enter a legacy choice even before photo release', async t => {
  const patches = [{ visible: false }, { visible: 'true' }, { chinese: '' }, { meaning: '', objectDescription: '' },
    { meaning: ' ', objectDescription: ' ' }, { verificationIssue: 'incomplete-evidence' },
    { verificationIssue: 'incomplete-evidence', needsChoose: true, chooseCandidates: [{ key: '1:0:0' }] }];
  for (const [index, patch] of patches.entries()) await t.test(String(index), async t => {
    const pending = { ...WORDS[0], visible: true, meaning: 'book', dictionaryStatus: 'uncertain',
      reading: '待核对', loadState: 'failed', ...patch };
    let retries = 0, plays = 0, choices = 0;
    const { page } = mount({ retryCard: async () => { retries++; }, listen: async () => { plays++; } });
    t.after(() => page.onUnload());
    page.startChoose = () => { choices++; };
    page.refreshCards([pending]); page.setData({ screen: 'cards' });
    assert.equal(page._photoReleased, false);
    assert.equal(page.data.currentNeedsPhoto, true);
    assert.match(page.data.currentNote, /物品信息不足.*重新拍照/);
    await page.listen();
    assert.equal(retries, 0); assert.equal(plays, 0); assert.equal(choices, 0);
    assert.equal(page.data.noticeError, true); assert.match(page.data.notice, /物品信息不足.*重新拍照/);
  });
});

test('an INCOMPLETE_EVIDENCE failure exposes a retake action instead of an endless retry', async t => {
  const pending = { ...WORDS[0], visible: true, meaning: 'book', dictionaryStatus: 'uncertain', reading: '待核对', loadState: 'failed' };
  let attempts = 0;
  const { page } = mount({ prepareScene: async () => [pending], retryCard: async () => {
    attempts++;
    throw Object.assign(new Error('Missing first-pass evidence'), { code: 'INCOMPLETE_EVIDENCE',
      card: { ...pending, verificationIssue: 'incomplete-evidence' } });
  } });
  t.after(() => page.onUnload());
  await page.capture(); await page.listen();
  assert.equal(attempts, 1); assert.equal(page.data.currentNeedsPhoto, true);
  assert.match(page.data.notice, /物品信息不足.*重新拍照/); assert.equal(page.data.noticeError, true);
  await page.listen(); assert.equal(attempts, 1);
});

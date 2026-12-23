import config from '../config.js';
import { createServices, Cancelled } from './services.js';
import { canSpeakCard } from './words.js';
import { cardFromRow } from './lexicon-resolve.js';
import { AUDIO_CACHE_LIMIT, boundedPreparation, pronunciationKey } from './preparation.js';

const NAVIGATION_QUIET_MS = 200;
const CHOICE_PENDING_NOTICE = '词义待确认的卡片可轻触选择；已就绪的词可听音。';
const BACKGROUND_PREPARATION_NOTICE = '已就绪的词可听音，其余继续准备；轻触可单独重试。';
const RETAKE_EVIDENCE_NOTICE = '物品信息不足，双击返回重新拍照。';
const EMPTY_SCENE_NOTICE = '这张照片暂未找到适合学习的物品，请换个角度拍摄。';
const hasTextEvidence = card => card?.verificationIssue !== 'incomplete-evidence' && card?.visible === true
  && typeof card.chinese === 'string' && card.chinese.trim().length > 0
  && ((typeof card.meaning === 'string' && card.meaning.trim().length > 0)
    || (typeof card.objectDescription === 'string' && card.objectDescription.trim().length > 0));
const LOADING_SCAN_STEPS = [-18, -9, 0, 9, 18, 9, 0, -9];
const EMPTY_CARD = { id: '', japanese: '', reading: '', romaji: '', partOfSpeech: '', loadState: '', loadError: '',
  chinese: '', example: '', translation: '', practiced: false, dictionaryStatus: '' };
const shortLabel = (text, count) => { const value = [...String(text || '')]; return value.length > count ? value.slice(0, count - 1).join('') + '…' : value.join(''); };
// Ink does not support word-break. Keep unspaced readings inside the card
// with explicit lines, without changing the vocabulary sent to speech.
function cardLines(text, count) {
  const characters = [...String(text || '')];
  const lines = [];
  for (let start = 0; start < characters.length; start += count) lines.push({ id: start, text: characters.slice(start, start + count).join('') });
  return lines.length ? lines : [{ id: 0, text: '' }];
}
const EMPTY_LINES = { japanese: cardLines('', 1), reading: cardLines('', 1), romaji: cardLines('', 1), pos: cardLines('', 1), chinese: cardLines('', 1) };
// Keep the complete candidate evidence, including later English synonyms.
// Explicit lines work in Ink without relying on browser-only word-break.
function choiceLines(text, columns) {
  const lines = [];
  let line = '', width = 0;
  for (const character of String(text || '')) {
    const size = character.codePointAt(0) >= 0x2e80 ? 2 : 1;
    if (width + size > columns && line) {
      lines.push({ id: lines.length, text: line }); line = ''; width = 0;
    }
    line += character; width += size;
  }
  if (line) lines.push({ id: lines.length, text: line });
  return lines;
}
const FIELD_LABELS = { aviat: '航空', comp: '计算机', med: '医学', bot: '植物学', zool: '动物学',
  chem: '化学', phys: '物理学', math: '数学', ling: '语言学', food: '食品', Buddh: '佛教', Shinto: '神道' };
const EMPTY_CHOICE_LINES = { chinese: [], word: [], pos: [], fields: [], english: [] };

function message(error, context = 'capture') {
  const detail = String(error?.message || '');
  if (error?.code === 'INCOMPLETE_EVIDENCE' || /物品信息不足|缺少完整识物信息/.test(detail)) return RETAKE_EVIDENCE_NOTICE;
  if (/原照片已释放/.test(detail)) return '照片已释放，双击返回重新拍照。';
  if (/密钥|核验权限|语音.*权限|API.?key|HTTP\s*(401|403)/i.test(detail)) {
    return context === 'audio' || /发音|语音|百炼/.test(detail)
      ? '发音服务配置异常，请联系开发者。' : '服务配置异常，请联系开发者。';
  }
  // A camera deadline does not prove permission denial. Preserve explicit
  // permission errors from the host, including ones with a timeout-like message.
  if (context === 'capture' && /^拍照等待较久/.test(detail)
    && !/NotAllowed|Permission/.test(String(error?.name || ''))) return '拍照等待较久，请检查相机后重试。';
  if (/NotAllowed|Permission|权限|授权/.test(`${error?.name} ${detail}`)) {
    return context === 'capture' ? '相机未获授权，请授权后重试。' : '服务未获授权，请联系开发者。';
  }
  if (/请求较多|繁忙|HTTP\s*429/i.test(detail)) return '服务繁忙，请稍后点选重试。';
  if (/HTTP\s*5\d\d/i.test(detail)) return '服务暂不可用，请稍后重试。';
  if (/超时|timeout|timed out/i.test(detail)) {
    if (context === 'audio') return '发音准备超时，点选重试。';
    if (context === 'word') return '词条核对超时，点选重试。';
  }
  if (/网络|连接失败|Network|Failed to fetch|fetch failed/i.test(detail)) {
    return '网络连接不稳定，请检查网络后重试。';
  }
  if (/异常偏长|发音.*(?:不符|不一致)|内容.*不符/.test(detail)) return '发音核对未通过，点选重试。';
  if (/发音核验.*(?:失败|异常)|百炼.*(?:异常|未返回)/.test(detail)) return '发音服务暂不可用，请稍后重试。';
  const clean = detail.replace(/[（(][^()（）]*(?:HTTP|[SAV]\d)[^()（）]*[)）]/gi, '').trim();
  return /[\u3400-\u9fff]/.test(clean) ? shortLabel(clean, 64)
    : context === 'audio' ? '发音请求失败，请重试。' : '操作未完成，请重试。';
}

export function createPage(injectedServices, deviceApis, now = () => performance.now(), pronunciationClips, dictionary) {
  return {
    data: {
      screen: 'capture', capturePhase: 'ready', captureAction: 'capture', homeIndex: 0, audioPhase: 'idle', appVersion: config.appVersion || '',
      confirmBack: false, confirmIndex: 0,
      cards: [], current: { ...EMPTY_CARD },
      index: 0, indexLabel: '00 / 00', listenedCount: 0,
      notice: '', noticeError: false, compactCard: false, currentNote: '', currentStatus: '', currentLines: EMPTY_LINES,
      currentNeedsPhoto: false, hasConfirmedWords: false,
      cardBodyHeight: 140, cardViewportHeight: 140, extendedCard: false, cardScroll: 0,
      previous: null, next: null, previousLabel: '', nextLabel: '', dots: [],
      hasPending: false, readyCount: 0, loadPercent: 0, loadPulse: 0, loadScanY: LOADING_SCAN_STEPS[0],
      sourceAction: 'back',
      chooseCandidates: [], chooseIndex: 0, chooseTitle: '', chooseStep: 0, chooseTotal: 0,
      chooseCurrent: { japanese: '', reading: '', posZh: '', glossZh: '' },
      choosePrevious: null, chooseNext: null, choosePreviousLabel: '', chooseNextLabel: '', chooseLabel: '',
      chooseShowEnglish: false, chooseEnglish: '',
      chooseLines: EMPTY_CHOICE_LINES, chooseBodyHeight: 84, chooseViewportHeight: 84,
      chooseExtended: false, chooseScroll: 0, chooseFieldHint: '',
      dictionaryEdition: dictionary?.info?.edition || '', dictionaryEntryCount: String(dictionary?.info?.entries || 0),
    },
    onLoad() {
      this._device = deviceApis;
      this._services = injectedServices || createServices({ ...config, pronunciationClips, dictionary }, deviceApis);
      this._dictionary = dictionary;
      this._ticket = 0;
      this._audioTicket = 0;
      this._visible = true;
      this._photoReleased = false;
      this._lastNavigation = null;
    },
    onShow() { this._visible = true; this._lastNavigation = null; },
    onHide() {
      this._visible = false;
      this.stopAutoScroll();
      this._lastNavigation = null;
      this.cancelWork();
      this._services?.clearPhoto?.();
      this._photoReleased = true;
      this.refreshCards();
      this.clearChoice();
      this.setData({ screen: this.data.screen === 'choose' ? 'capture' : this.data.screen,
        capturePhase: 'ready', audioPhase: 'idle',
        notice: '操作已暂停，可继续学习。', noticeError: false });
    },
    onUnload() { this._visible = false; this.stopAutoScroll(); this.cancelWork(); this._services?.dispose?.(); },
    valid(ticket) { return this._visible && ticket === this._ticket; },
    startLoading() {
      this.stopLoading();
      this.setData({ loadPulse: 0, loadScanY: LOADING_SCAN_STEPS[0] });
      this._loadingTimer = setInterval(() => {
        if (!this._visible) return;
        const loadPulse = (this.data.loadPulse + 1) % LOADING_SCAN_STEPS.length;
        this.setData({ loadPulse, loadScanY: LOADING_SCAN_STEPS[loadPulse] });
      }, 600);
    },
    stopLoading() {
      if (this._loadingTimer !== undefined) clearInterval(this._loadingTimer);
      this._loadingTimer = undefined;
    },
    cancelWork() {
      this._captureController?.abort();
      this._captureController = undefined;
      this.cancelChoicePreparation();
      this._dictionary?.cancel?.();
      this.stopLoading();
      this._ticket += 1;
      this._audioTicket += 1;
      this._services?.cancel();
      this.finishPending();
    },
    finishPending() {
      const cards = this.data.cards.map((card) => {
        if (card.loadState === 'ready') return card;
        return { ...card, dictionaryStatus: card.dictionaryStatus === 'pending' ? 'uncertain' : card.dictionaryStatus,
          loadState: 'failed', loadError: card.loadError || '加载已停止，点选重试。' };
      });
      if (cards.length) this.refreshCards(cards);
    },
    stopAutoScroll() {
      if (this._autoScroll) { clearInterval(this._autoScroll); this._autoScroll = null; }
    },
    // Long cards are taller than the viewport; while the word is playing the
    // remaining lines scroll into view on their own so nobody has to swipe.
    startAutoScroll() {
      this.stopAutoScroll();
      if (!this.data.extendedCard || this.data.screen !== 'cards') return;
      const max = Math.max(0, this.data.cardBodyHeight - this.data.cardViewportHeight);
      if (max <= 0) return;
      this._autoScroll = setInterval(() => {
        if (!this._visible || this.data.screen !== 'cards') { this.stopAutoScroll(); return; }
        const next = Math.min(max, this.data.cardScroll + 40);
        this.setData({ cardScroll: next });
        if (next >= max) this.stopAutoScroll();
      }, 1400);
    },
    stopPlayback() {
      this.stopAutoScroll();
      this._audioTicket += 1;
      this._services?.cancelRetry?.();
      if (this._services?.cancelAudio) this._services.cancelAudio(); else this._services?.cancel();
      if (this.data.audioPhase === 'preparing' && this.data.current?.loadState === 'loading') {
        const id = this.data.current.id;
        this.refreshCards(this.data.cards.map((card) => card.id === id
          ? { ...card, loadState: 'failed', loadError: '加载已停止，点选重试。' } : card));
      }
      this.setData({ audioPhase: 'idle' });
    },
    validAudio(ticket) { return this._visible && ticket === this._audioTicket; },
    mergeCards(incoming) {
      const selected = this.data.current;
      const existing = new Map(this.data.cards.map((card) => [card.id, card]));
      const cards = incoming.filter((card) => card.dictionaryStatus !== 'skipped').map((card) => {
        const old = existing.get(card.id);
        if (old && canSpeakCard(old) && !canSpeakCard(card)
          && !['dictionary-version', 'supplement-conflict', 'incomplete-evidence'].includes(card.verificationIssue)) return old;
        const unchanged = old && old.japanese === card.japanese && old.reading === card.reading;
        return unchanged ? { ...card, practiced: old.practiced, requested: old.requested } : card;
      });
      const index = cards.findIndex((card) => card.id === selected?.id);
      const same = index >= 0 && cards[index].reading === selected.reading && cards[index].japanese === selected.japanese;
      const scroll = this.data.cardScroll;
      if (!same && this.data.audioPhase !== 'idle') this.stopPlayback();
      this.refreshCards(cards, index < 0 ? Math.min(this.data.index, cards.length - 1) : index);
      if (same) this.setData({ cardScroll: scroll });
    },
    showNotice(value, error = false) { this.setData({ notice: shortLabel(value, 64), noticeError: error }); },
    refreshCards(cards = this.data.cards, index = this.data.index) {
      cards = cards.filter((card) => card.dictionaryStatus !== 'skipped').map((card) => {
        if (!canSpeakCard(card) || typeof this._services?.isAudioReady !== 'function') return card;
        if (this._services.isAudioReady(card)) return card.loadState === 'ready' && !card.loadError && !card.loadIssue
          ? card : { ...card, loadState: 'ready', loadError: '', loadIssue: '' };
        // Card history survives audio eviction, but ready must mean a validated
        // clip is still in memory. A released clip can be loaded on demand.
        return card.loadState === 'ready'
          ? { ...card, loadState: 'failed', loadIssue: 'deferred', loadError: '发音缓存已释放，轻触重新加载。' } : card;
      });
      // Navigation only changes the selected card. Keep the existing array when
      // every item is unchanged so setData does not copy all cards on every slide.
      const cardsChanged = cards.length !== this.data.cards.length || cards.some((card, item) => card !== this.data.cards[item]);
      if (!cardsChanged) cards = this.data.cards;
      const selected = Math.max(0, Math.min(index, cards.length - 1));
      const previous = cards[selected - 1] || null;
      const next = cards[selected + 1] || null;
      const dotStart = Math.max(0, Math.min(selected - 2, cards.length - 5));
      const current = cards[selected];
      const compactCard = (current?.japanese || current?.chinese || '').length > 11 || (current?.reading?.length || 0) > 16 ||
        (current?.romaji?.length || 0) > 30 || (current?.chinese?.length || 0) > 16;
      const currentLines = { japanese: cardLines(current?.japanese || current?.chinese, compactCard ? 16 : 11),
        reading: cardLines(!current ? '' : canSpeakCard(current) ? current.reading : '暂未加载', compactCard ? 20 : 16),
        romaji: cardLines(current?.romaji, compactCard ? 34 : 30),
        pos: cardLines(current?.partOfSpeech || '暂未加载', compactCard ? 22 : 18),
        chinese: cardLines(current?.chinese, compactCard ? 22 : 18) };
      const cardBodyHeight = compactCard
        ? currentLines.japanese.length * 20 + currentLines.reading.length * 16 +
          (currentLines.romaji.length + currentLines.pos.length + currentLines.chinese.length) * 14 + 24
        : currentLines.japanese.length * 32 + currentLines.reading.length * 20 +
          (currentLines.romaji.length + currentLines.pos.length + currentLines.chinese.length) * 18 + 32;
      const readyCount = cards.filter((card) => card.loadState === 'ready').length;
      const currentNeedsPhoto = !!current && !canSpeakCard(current) && !hasTextEvidence(current);
      const selectionChanged = current?.id !== this.data.current?.id;
      this.setData({ ...(cardsChanged ? { cards } : {}), index: selected, current: cards[selected] || { ...EMPTY_CARD },
        ...(selectionChanged ? { notice: '', noticeError: false } : {}),
        currentNeedsPhoto, hasConfirmedWords: cards.some(canSpeakCard),
        hasPending: cards.some((card) => card.loadState !== 'ready'),
        readyCount, loadPercent: cards.length ? Math.round(readyCount * 100 / cards.length) : 0,
        indexLabel: `${String(cards.length ? selected + 1 : 0).padStart(2, '0')} / ${String(cards.length).padStart(2, '0')}`,
        listenedCount: cards.filter((card) => card.practiced).length,
        compactCard,
        currentLines, cardBodyHeight, cardViewportHeight: Math.min(168, cardBodyHeight),
        extendedCard: cardBodyHeight > 168, cardScroll: 0,
        currentNote: currentNeedsPhoto ? RETAKE_EVIDENCE_NOTICE
          : current?.loadError ? message({ message: current.loadError }, canSpeakCard(current) ? 'audio' : 'word') : '',
        currentStatus: currentNeedsPhoto ? '需要重新拍照确认'
          : current?.needsChoose ? '词义待确认 · 轻触选择'
          : current?.loadState === 'ready'
          ? current.dictionaryStatus === 'ai' ? 'AI补充 · 点选听音' : current.practiced ? '已听过 · 点选再听' : '点选听日语发音'
          : !current || !canSpeakCard(current) ? '加载未完成 · 轻触重试'
            : current.loadIssue === 'deferred' ? '点选准备日语发音' : '发音未就绪 · 点选重试',
        previous, next, previousLabel: shortLabel(previous?.chinese || previous?.japanese, 3),
        nextLabel: shortLabel(next?.chinese || next?.japanese, 3),
        dots: cards.slice(dotStart, dotStart + 5).map((card, item) => ({ id: card.id, index: dotStart + item,
          selected: dotStart + item === selected, practiced: card.practiced })),
      });
    },
    showEmptyScene() {
      this.stopPlayback();
      this.stopLoading();
      this.clearChoice();
      this._services.clearPhoto?.();
      this._photoReleased = true;
      this._cameraEnteredAt = now();
      this._lastCaptureTap = undefined;
      this.refreshCards([], 0);
      this.setData({ screen: 'capture', capturePhase: 'camera', confirmBack: false, confirmIndex: 0 });
      this.showNotice(EMPTY_SCENE_NOTICE);
    },
    captureOrCancel() {
      if (this.data.screen !== 'capture') return;
      if (this.data.capturePhase === 'ready') return this.capture();
      if (this.data.capturePhase === 'camera') return this.shootPhoto();
    },
    // The camera page is a real step: 开始使用 only opens it, and the shutter
    // fires from its own button so nobody is photographed by surprise.
    homeStart() {
      this._cameraEnteredAt = now();
      this.setData({ capturePhase: 'camera', notice: '', noticeError: false });
    },
    shootPhoto() {
      if (this.data.capturePhase !== 'camera') return;
      // A tap that started on 开始使用 can land on this screen right after the
      // swap; ignore it so the shutter only fires on a deliberate press.
      if (now() - (this._cameraEnteredAt || 0) < 500) return;
      return this.capture();
    },
    // A single tap during capture or preparation must do nothing; going back
    // needs a deliberate double tap.
    captureTap() {
      if (this.data.screen !== 'capture' || this.data.capturePhase === 'ready' || this.data.capturePhase === 'camera') return;
      const at = now();
      const last = this._lastCaptureTap;
      this._lastCaptureTap = at;
      if (last === undefined || at - last > 400) return;
      this.cancelCapture();
    },
    cancelCapture() {
      if (this.data.screen !== 'capture' || this.data.capturePhase === 'ready' || this.data.capturePhase === 'camera') return;
      this.cancelWork();
      this._services?.clearPhoto?.();
      this._photoReleased = true;
      this._lastCaptureTap = undefined;
      this._cameraEnteredAt = now();
      this.setData({ screen: 'capture', capturePhase: 'camera', audioPhase: 'idle', notice: '', noticeError: false });
    },
    async capture() {
      if (this.data.capturePhase !== 'ready' && this.data.capturePhase !== 'camera') return;
      this.cancelWork();
      const ticket = this._ticket;
      const captureController = new AbortController();
      this._captureController = captureController;
      this._lastCaptureTap = undefined;
      this.refreshCards([], 0);
      this._captureStarted = now();
      this.setData({ screen: 'capture', capturePhase: 'capturing', notice: '', noticeError: false });
      this.startLoading();
      let photoReceived = false;
      let entered = false;
      let backgroundStopped = false;
      const stopPreparation = () => {
        if (backgroundStopped) return;
        // A deliberate single-card operation takes ownership. Ignore even a
        // bridge callback that arrives after its cancellation was requested.
        backgroundStopped = true;
        this._services.cancelScenePreparation?.();
        this.finishPending();
      };
      try {
        // Start the camera synchronously in the interaction call stack. Only
        // waiting is bounded, so cancelling also clears the camera wait timer.
        const capturePromise = Promise.resolve(this._services.capture());
        // If cancellation beats the bounded wait's first microtask, the real
        // camera can still reject later. Consume that orphaned rejection too.
        void capturePromise.catch(() => {});
        const photo = await boundedPreparation(() => capturePromise, captureController.signal, 20000,
          '拍照等待较久，请检查相机后重试。');
        if (this._captureController === captureController) this._captureController = undefined;
        if (!this.valid(ticket)) return;
        photoReceived = true;
        this._photoReleased = false;
        this.setData({ capturePhase: 'recognizing' });
        this._stopScenePreparation = stopPreparation;
        const result = await this._services.prepareScene(photo, (phase) => {
          if (this.valid(ticket) && !entered && !backgroundStopped) this.setData({ capturePhase: phase });
        }, (partial) => {
          if (!this.valid(ticket) || backgroundStopped) return;
          this.mergeCards(partial);
          // A terminal removal can empty an early-entry reel while other
          // batches still run. Show preparation until the final result settles.
          if (entered && !this.data.cards.length) {
            this.setData({ screen: 'capture', capturePhase: 'verifying', confirmBack: false });
            this.startLoading();
          } else if (entered && this.data.screen === 'capture') {
            this.selectFirstReady();
            this.setData({ screen: 'cards', capturePhase: 'ready' });
            this.stopLoading();
            this.showNotice(BACKGROUND_PREPARATION_NOTICE);
          }
        }, (partial) => {
          if (!this.valid(ticket) || backgroundStopped || entered
            || !partial.some((card) => card.dictionaryStatus !== 'skipped')) return;
          entered = true;
          this.mergeCards(partial);
          this.selectFirstReady();
          this.setData({ screen: 'cards', capturePhase: 'ready' });
          this.stopLoading();
          console.info('[AIUI experience]', JSON.stringify({ stage: 'capture-to-card-entry',
            elapsedMs: Math.round(now() - this._captureStarted), ready: this.data.readyCount, total: partial.length }));
          this.showNotice(BACKGROUND_PREPARATION_NOTICE);
        });
        if (!this.valid(ticket) || backgroundStopped) return;
        backgroundStopped = true;
        const cards = result.filter((card) => card.dictionaryStatus !== 'skipped');
        if (!cards.length) { this.showEmptyScene(); return; }
        if (entered) {
          // Do not reopen the choice screen, move the selection, or overwrite a
          // playback notice when bounded background preparation completes.
          this.mergeCards(cards);
          if (this.data.screen === 'capture') {
            this.selectFirstReady();
            this.setData({ screen: 'cards', capturePhase: 'ready' });
            this.showNotice(BACKGROUND_PREPARATION_NOTICE);
          }
          if (this.data.screen === 'cards' && this.data.audioPhase === 'idle' && !this.data.confirmBack
            && !this.data.noticeError && this.data.notice === BACKGROUND_PREPARATION_NOTICE) {
            this.showNotice(this.data.cards.some((card) => card.needsChoose) ? CHOICE_PENDING_NOTICE
              : this.data.hasPending ? '未完成的词可点选重试，其他词可直接听音。'
              : '左右切换词卡 · 轻触听日语发音');
          }
          return;
        }
        // Small scenes keep the guided choice flow. Large scenes go straight
        // to the reel so users can confirm only the words they want to learn.
        const choices = cards.filter((card) => card.needsChoose);
        if (choices.length && cards.length <= AUDIO_CACHE_LIMIT) {
          this._choiceDrafts = cards.filter((card) => !card.needsChoose);
          this._choiceQueue = choices;
          this.mergeCards(this._choiceDrafts);
          this.startChoose();
          return;
        }
        this.mergeCards(cards);
        this.selectFirstReady();
        this.setData({ screen: 'cards', capturePhase: 'ready' });
        console.info('[AIUI experience]', JSON.stringify({ stage: 'capture-to-ready-cards',
          elapsedMs: Math.round(now() - this._captureStarted), ready: this.data.readyCount, total: cards.length }));
        this.showNotice(choices.length ? CHOICE_PENDING_NOTICE
          : this.data.hasPending ? '未完成的词可点选重试，其他词可直接听音。'
          : '左右切换词卡 · 轻触听日语发音');
      } catch (error) {
        if (!this.valid(ticket) || backgroundStopped || error instanceof Cancelled) return;
        this._services.cancel();
        this.finishPending();
        this.selectFirstReady();
        if (!photoReceived) {
          this._services.clearPhoto?.();
          this._photoReleased = true;
          this._lastCaptureTap = undefined;
          this._cameraEnteredAt = now();
        }
        this.setData({ screen: this.data.cards.length ? 'cards' : 'capture', capturePhase: photoReceived ? 'ready' : 'camera' });
        this.showNotice(message(error), true);
      } finally {
        if (this._captureController === captureController) this._captureController = undefined;
        captureController.abort();
        if (this._stopScenePreparation === stopPreparation) this._stopScenePreparation = undefined;
        if (this.valid(ticket)) this.stopLoading();
      }
    },
    clearChoice() {
      this.cancelChoicePreparation();
      this._choiceQueue = [];
      this._choiceDrafts = [];
      this._chosenCards = [];
      this._choiceStep = 0;
      this._choosing = false;
      this._lastChoiceConfirmation = undefined;
      this._choiceReturnId = undefined;
      this.setData({ chooseCandidates: [], chooseIndex: 0, chooseStep: 0, chooseTotal: 0,
        chooseCurrent: { japanese: '', reading: '', posZh: '', glossZh: '' },
        choosePrevious: null, chooseNext: null, chooseShowEnglish: false, chooseEnglish: '',
        chooseLines: EMPTY_CHOICE_LINES, chooseExtended: false, chooseScroll: 0, chooseFieldHint: '' });
    },
    startChoose() {
      this.cancelChoicePreparation();
      this._choosing = false;
      this._lastChoiceConfirmation = undefined;
      this._choiceStep = 0;
      this._chosenCards = [];
      this.setData({ screen: 'choose', notice: '', noticeError: false, chooseCandidates: [] });
      this.showChooseStep();
    },
    showChooseStep() {
      const card = this._choiceQueue?.[this._choiceStep];
      if (!card) return this.finishChoose();
      this._choiceCard = card;
      this._lastChooseNavigation = null;
      this.setData({
        chooseTitle: shortLabel(card.chinese || card.japanese, 12),
        chooseStep: this._choiceStep + 1,
        chooseTotal: this._choiceQueue.length,
        chooseCandidates: (card.chooseCandidates || []).slice(0, 3).map((row, index) => ({
          id: `${card.id}-${index}`, index,
          japanese: row.japanese, reading: row.reading, posZh: row.posZh, glossZh: row.glossZh, glossEn: row.glossEn || '',
          fields: Array.isArray(row.fields) ? row.fields : [],
        })),
        notice: '左右切换 · 轻触确认 · 双击返回',
      });
      this.renderChoice(0);
    },
    renderChoice(index) {
      const candidates = this.data.chooseCandidates;
      const current = candidates[index];
      if (!current) return;
      const previous = candidates[index - 1] || null;
      const next = candidates[index + 1] || null;
      const needsEnglish = new Set(candidates.map((item) => item.glossZh)).size < candidates.length
        || new Set(candidates.map((item) => item.japanese)).size < candidates.length;
      const english = needsEnglish ? String(current.glossEn || '') : '';
      const fields = [...new Set(current.fields || [])];
      const fieldHint = fields.length ? '领域：' + fields.map(tag => FIELD_LABELS[tag] || tag).join(' / ') : '';
      const lines = { chinese: choiceLines(current.glossZh, 28),
        word: choiceLines(`${current.japanese} · ${current.reading}`, 46),
        pos: choiceLines(current.posZh, 52), fields: choiceLines(fieldHint, 52), english: choiceLines(english, 52) };
      const groups = Object.values(lines).filter(group => group.length).length;
      const bodyHeight = lines.chinese.length * 27 + lines.word.length * 18
        + (lines.pos.length + lines.fields.length + lines.english.length) * 16 + Math.max(0, groups - 1) * 4;
      const viewportHeight = Math.max(84, Math.min(160, bodyHeight));
      this.setData({
        chooseIndex: index,
        chooseShowEnglish: needsEnglish,
        chooseEnglish: english, chooseFieldHint: fieldHint,
        chooseLines: lines, chooseBodyHeight: bodyHeight, chooseViewportHeight: viewportHeight,
        chooseExtended: bodyHeight > viewportHeight, chooseScroll: 0,
        notice: bodyHeight > viewportHeight ? '上下查看释义 · 左右切换 · 轻触确认' : '左右切换 · 轻触确认 · 双击返回',
        chooseCurrent: { japanese: current.japanese, reading: current.reading, posZh: current.posZh, glossZh: current.glossZh },
        choosePrevious: previous,
        chooseNext: next,
        // Side labels use the Chinese meaning: a beginner cannot tell 橋 from 箸.
        choosePreviousLabel: previous ? shortLabel(previous.glossZh || previous.japanese, 3) : '起点',
        chooseNextLabel: next ? shortLabel(next.glossZh || next.japanese, 3) : '终点',
        chooseLabel: `${index + 1} / ${candidates.length}`,
      });
    },
    // Same temple-slide quiet window as the card reel: one long slide must not
    // jump several candidates, and a reverse gesture acts immediately.
    moveChoice(delta, source = 'tap') {
      const direction = delta < 0 ? -1 : delta > 0 ? 1 : 0;
      if (!direction) return;
      const time = now();
      const previous = this._lastChooseNavigation;
      const elapsed = previous ? time - previous.time : Infinity;
      const slider = source === 'slider' || (previous?.slider && elapsed < NAVIGATION_QUIET_MS);
      this._lastChooseNavigation = { direction, time, slider };
      if (slider && previous?.direction === direction && elapsed < NAVIGATION_QUIET_MS) return;
      const index = Math.max(0, Math.min(this.data.chooseCandidates.length - 1, this.data.chooseIndex + direction));
      if (index !== this.data.chooseIndex) this.renderChoice(index);
    },
    previousChoice() { this.moveChoice(-1); },
    nextChoice() { this.moveChoice(1); },
    confirmChoice() { return this.applyChoice(this.data.chooseIndex); },
    async applyChoice(index) {
      if (this._choosing || this.data.screen !== 'choose') return;
      const card = this._choiceQueue?.[this._choiceStep];
      const row = card?.chooseCandidates?.[index];
      if (!card || !row) return;
      // One confirmation burst must not also accept the next object. Use the
      // same short quiet window as navigation; a new choice session starts free.
      const time = now();
      const previous = this._lastChoiceConfirmation;
      this._lastChoiceConfirmation = time;
      if (previous !== undefined && time - previous < NAVIGATION_QUIET_MS) return;
      this._choosing = true;
      const built = cardFromRow(row, { id: card.id, x: card.x, y: card.y, confidence: card.confidence,
        chinese: card.chinese }, row.edition || card.dictionaryEdition || '');
      this._chosenCards = [...(this._chosenCards || []), built];
      this._choiceStep += 1;
      if (this._choiceStep < this._choiceQueue.length) { this._choosing = false; this.showChooseStep(); return; }
      const queue = this._choiceQueue;
      await this.finishChoose();
      if (this._choiceQueue === queue) this._choosing = false;
    },
    cancelChoicePreparation() {
      const owner = this._choicePreparation;
      if (!owner) return;
      this._choicePreparation = undefined;
      owner.controller.abort();
      this.refreshCards(this.data.cards.map((card) => owner.pending.get(card.id) === pronunciationKey(card)
        && card.loadState === 'loading'
        ? { ...card, loadState: 'failed', loadError: '加载已停止，点选重试。', loadIssue: 'audio' } : card));
    },
    async finishChoose() {
      this.cancelChoicePreparation();
      const chosen = this._chosenCards || [];
      const returnId = this._choiceReturnId;
      this._choiceReturnId = undefined;
      // Auto-preload follows photo positions, not confirmation order. A card
      // explicitly opened from the reel is a user-requested load at any position.
      const ordered = [...(this._choiceDrafts || []), ...chosen]
        .sort((a, b) => (Number(a.x) || 0) - (Number(b.x) || 0));
      const eligible = new Set(ordered.slice(0, AUDIO_CACHE_LIMIT).map((card) => card.id));
      if (returnId && chosen.length === 1) eligible.add(returnId);
      const chosenIds = new Set(chosen.map((card) => card.id));
      const cards = ordered.map((card) => !chosenIds.has(card.id) ? card
        : eligible.has(card.id) ? { ...card, loadState: 'loading', loadError: '', loadIssue: '' }
          : { ...card, loadState: 'failed', loadIssue: 'deferred', loadError: '这个词的发音尚未准备，轻触加载。' });
      const queued = cards.filter((card) => chosenIds.has(card.id) && eligible.has(card.id));
      const owner = { controller: new AbortController(), pending: new Map(queued.map((card) => [card.id, pronunciationKey(card)])) };
      this._choicePreparation = owner;
      this.mergeCards(cards);
      if (returnId) this.refreshCards(this.data.cards, Math.max(0, this.data.cards.findIndex((card) => card.id === returnId)));
      else this.selectFirstReady();
      this.setData({ screen: 'cards', capturePhase: 'ready', audioPhase: 'idle', chooseCandidates: [] });
      const ticket = this._ticket;
      const audioTicket = this._audioTicket;
      const selectedId = this.data.current.id;
      const valid = () => this.valid(ticket) && this._choicePreparation === owner && !owner.controller.signal.aborted;
      // Match the scene preparation limit: choices must not bypass the gateway
      // concurrency bound. A cancelled owner never starts another queued word.
      const limit = Math.min(3, Math.max(1, Math.floor(Number(config.preparationConcurrency)) || 1));
      let next = 0;
      const prepareNext = async () => {
        while (valid() && next < queued.length) {
          const card = queued[next++];
          let patch;
          try {
            await boundedPreparation((signal) => this._services.prepareAudio(card, signal), owner.controller.signal,
              config.wordPreparationTimeoutMs || 10000, '发音加载超时，点选重试。');
            patch = { loadState: 'ready', loadError: '', loadIssue: '' };
          } catch {
            patch = { loadState: 'failed', loadError: '发音准备失败，点选重试。', loadIssue: 'audio' };
          }
          if (!valid()) return;
          owner.pending.delete(card.id);
          const identity = pronunciationKey(card);
          const index = this.data.cards.findIndex((item) => item.id === card.id && pronunciationKey(item) === identity);
          if (index >= 0) this.refreshCards(this.data.cards.map((item) => item.id === card.id
            ? { ...item, ...patch } : item), this.data.index);
        }
      };
      await Promise.all(Array.from({ length: Math.min(limit, queued.length) }, () => prepareNext()));
      if (!valid()) return;
      this._choicePreparation = undefined;
      owner.controller.abort();
      if (this.data.screen === 'cards' && this.data.audioPhase === 'idle' && this._audioTicket === audioTicket
        && this.data.current.id === selectedId) this.showNotice('左右切换词卡 · 轻触听日语发音');
    },
    selectFirstReady() {
      const index = this.data.cards.findIndex((card) => card.loadState === 'ready' && canSpeakCard(card));
      this.refreshCards(this.data.cards, Math.max(0, index));
    },
    move(delta, source = 'tap') {
      if (this.data.screen !== 'cards' || !this.data.cards.length) return;
      const direction = delta < 0 ? -1 : delta > 0 ? 1 : 0;
      if (!direction) return;
      const time = now();
      const previous = this._lastNavigation;
      const elapsed = previous ? time - previous.time : Infinity;
      const slider = source === 'slider' || (previous?.slider && elapsed < NAVIGATION_QUIET_MS);
      // A temple slide may report several direction keys or a follow-up tap.
      // Extend the quiet window for every report, rather than accepting another
      // step midway through one long burst. Reverse direction immediately.
      // Independent pointer taps remain independent actions.
      this._lastNavigation = { direction, time, slider };
      if (slider && previous?.direction === direction && elapsed < NAVIGATION_QUIET_MS) return;
      if (this.data.audioPhase !== 'idle') {
        this.stopPlayback();
        this.setData({ audioPhase: 'idle', notice: '选中一张卡片，按确认听日语发音。', noticeError: false });
      }
      const index = Math.max(0, Math.min(this.data.cards.length - 1, this.data.index + direction));
      if (index !== this.data.index) this.refreshCards(this.data.cards, index);
    },
    previousCard() { this.move(-1); },
    nextCard() { this.move(1); },
    selectCard(event) {
      const dataset = event.currentTarget?.dataset || event.target?.dataset || {};
      const index = Number(dataset.index);
      if (Number.isInteger(index) && index >= 0 && index < this.data.cards.length) {
        if (index !== this.data.index && this.data.audioPhase !== 'idle') this.stopPlayback();
        this._lastNavigation = null;
        this.refreshCards(this.data.cards, index);
      }
    },
    async listen() {
      if (this.data.screen !== 'cards' || !this.data.cards.length || this.data.audioPhase !== 'idle') return;
      this.refreshCards();
      if (!canSpeakCard(this.data.current) && !hasTextEvidence(this.data.current)) {
        this.showNotice(RETAKE_EVIDENCE_NOTICE, true);
        return;
      }
      if (this.data.current.needsChoose) {
        this._stopScenePreparation?.();
        this.cancelChoicePreparation();
        this.stopPlayback();
        const selected = this.data.current;
        this._choiceReturnId = selected.id;
        this._choiceDrafts = this.data.cards.filter((card) => card.id !== selected.id);
        this._choiceQueue = [selected];
        this.startChoose();
        return;
      }
      if (this.data.current.loadState !== 'ready' || !canSpeakCard(this.data.current)) {
        this._stopScenePreparation?.();
        this.cancelChoicePreparation();
      }
      this.stopPlayback();
      this.refreshCards();
      const ticket = this._audioTicket;
      const selectedId = this.data.current.id;
      let card = this.data.current;
      const updateCard = (value) => {
        const index = this.data.cards.findIndex((item) => item.id === selectedId);
        if (index < 0) return;
        this.refreshCards(this.data.cards.map((item) => item.id === selectedId ? { ...item, ...value, id: selectedId } : item), index);
      };
      const skipCard = (value) => {
        if (value?.dictionaryStatus !== 'skipped') return false;
        updateCard(value);
        this.stopAutoScroll();
        this.setData({ audioPhase: 'idle' });
        if (!this.data.cards.length) this.showEmptyScene();
        else this.showNotice('已跳过无法确定的物品，可继续学习其他词。');
        return true;
      };
      const retry = card.loadState !== 'ready' || !canSpeakCard(card);
      this.setData({ audioPhase: retry ? 'preparing' : 'starting', notice: '', noticeError: false });
      try {
        if (retry) {
          updateCard({ loadState: 'loading', loadError: '' });
          this.showNotice(canSpeakCard(card) ? '正在重新加载这个词的发音…' : '正在重新核对这个词…');
          card = await this._services.retryCard(card, (phase) => {
            if (this.validAudio(ticket)) this.showNotice(phase === 'preparing' ? '正在加载这个词的发音…' : '正在重新核对这个词…');
          });
          if (!this.validAudio(ticket)) return;
          if (skipCard(card)) return;
          updateCard(card);
        }
        const result = await this._services.listen(card, (phase) => {
          if (this.validAudio(ticket)) {
            this.setData({ audioPhase: phase,
              notice: phase === 'playing' ? `正在播放「${card.reading}」…` : '正在加载这个词的发音…' });
            if (phase === 'playing') this.startAutoScroll();
          }
        });
        if (!this.validAudio(ticket)) return;
        if (result?.completed === false) {
          updateCard({ requested: true });
          this.setData({ audioPhase: 'idle' });
          this.showNotice(`已请求朗读「${card.reading}」，可点选重听。`);
          return;
        }
        updateCard({ practiced: true, loadState: 'ready', loadError: '' });
        this.stopAutoScroll();
        this.setData({ audioPhase: 'idle' });
        this.showNotice('听完了。左右切换，继续学习。');
      } catch (error) {
        if (!this.validAudio(ticket) || error instanceof Cancelled) return;
        if (skipCard(error.card)) return;
        const context = canSpeakCard(error.card || card) ? 'audio' : 'word';
        const detail = message(error, context);
        const label = detail === '操作未完成，请重试。' ? '词条核对失败，点选重试。' : detail;
        updateCard({ ...(error.card || {}), loadState: 'failed', loadError: label });
        this.setData({ audioPhase: 'idle' });
        this.showNotice(label, true);
      }
    },
    playSelected() {
      if (this.data.screen !== 'cards') return;
      // The tail of the last choice gesture can arrive after the card view has
      // appeared. Do not let it cancel queued audio and start a manual retry.
      const time = now();
      if (this._lastChoiceConfirmation !== undefined && time - this._lastChoiceConfirmation < NAVIGATION_QUIET_MS) {
        this._lastChoiceConfirmation = time;
        return;
      }
      if (this.data.audioPhase !== 'idle') { this.stopPlayback(); this.showNotice('已停止。'); return; }
      if (this.data.cards.length) return this.listen();
    },
    retryVerification() { return this.listen(); },
    back() {
      if (this.data.screen === 'capture' && this.data.capturePhase !== 'ready' && this.data.capturePhase !== 'camera') { this.cancelCapture(); return; }
      // Leaving the card page is easy to trigger by accident on the temple
      // controls, so ask first and default to staying.
      if (this.data.confirmBack) { this.dismissBackConfirm(); return; }
      if (this.data.screen === 'cards' && this.data.cards.length) {
        this.setData({ confirmBack: true, confirmIndex: 0, notice: '', noticeError: false });
        return;
      }
      this.leavePage();
    },
    dismissBackConfirm() { this.setData({ confirmBack: false }); },
    acceptBackConfirm() { this.setData({ confirmBack: false }); this.leavePage(); },
    leavePage() {
      if (this.data.screen === 'choose') {
        this.cancelWork();
        this._choiceQueue = [];
        this._choiceDrafts = [];
        this._chosenCards = [];
        this.setData({ screen: 'capture', capturePhase: 'ready', chooseCandidates: [], notice: '', noticeError: false });
        return;
      }
      if (this.data.screen === 'sources') {
        this.setData({ screen: this._sourceReturnScreen || 'capture', captureAction: 'capture', homeIndex: 0, notice: '', noticeError: false }); return;
      }
      this._lastNavigation = null;
      this.cancelWork();
      this.setData({ notice: '', noticeError: false, capturePhase: 'ready', captureAction: 'capture', homeIndex: 0, audioPhase: 'idle' });
      if (this.data.screen === 'cards') this.setData({ screen: 'capture' });
      this._services?.clearPhoto?.();
    },
    retake() {
      this._lastNavigation = null;
      this.cancelWork();
      this._services?.clearPhoto?.();
      this.setData({ screen: 'capture', capturePhase: 'ready', captureAction: 'capture', homeIndex: 0, audioPhase: 'idle', notice: '', noticeError: false });
    },
    homeSources() { this.showSources(); },

    showSources() {
      if (this.data.screen === 'sources') return;
      this._sourceReturnScreen = this.data.screen;
      this.cancelWork();
      this.setData({ screen: 'sources', sourceAction: 'back', capturePhase: 'ready', audioPhase: 'idle', notice: '', noticeError: false,
        ...(dictionary?.info ? { dictionaryEdition: dictionary.info.edition, dictionaryEntryCount: String(dictionary.info.entries) } : {}) });
    },
    onKeyUp(event) {
      const code = event.code;
      if (this.data.confirmBack) {
        event.preventDefault();
        if (code === 'Enter') {
          if (this.data.confirmIndex === 1) this.acceptBackConfirm(); else this.dismissBackConfirm();
        } else if (code === 'Backspace') {
          this.dismissBackConfirm();
        } else if (code === 'ArrowLeft' || code === 'ArrowUp') {
          this.setData({ confirmIndex: 0 });
        } else if (code === 'ArrowRight' || code === 'ArrowDown') {
          this.setData({ confirmIndex: 1 });
        }
        return;
      }
      if (code === 'Backspace') {
        if (this.data.screen !== 'capture' || this.data.capturePhase !== 'ready') {
          event.preventDefault(); this.back();
        }
        return;
      }
      if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(code)) return;
      event.preventDefault();
      if (this.data.screen === 'capture' && this.data.capturePhase !== 'ready') {
        if (this.data.capturePhase === 'camera') { if (code === 'Enter') this.shootPhoto(); return; }
        return;
      }
      const direction = code === 'ArrowUp' || code === 'ArrowLeft' ? -1 : 1;
      if (this.data.screen === 'choose') {
        if (code === 'Enter') { void this.confirmChoice(); return; }
        if (this.data.chooseExtended && (code === 'ArrowUp' || code === 'ArrowDown')) {
          this.setData({ chooseScroll: Math.max(0, Math.min(this.data.chooseBodyHeight - this.data.chooseViewportHeight,
            this.data.chooseScroll + direction * 42)) });
          return;
        }
        this.moveChoice(direction, 'slider');
        return;
      }
      if (this.data.screen === 'sources') {
        if (code === 'Enter') this.back();
      } else if (this.data.screen === 'capture') {
        // Temple direction events use Up/Down; desktop input can use Left/Right.
        // Both select the same two home actions, and only confirmation opens one.
        if (code === 'Enter') {
          if (this.data.homeIndex === 1) this.showSources(); else this.homeStart();
        } else {
          this.setData({ homeIndex: direction > 0 ? 1 : 0 });
        }
      } else if (this.data.screen === 'cards') {
        if (code === 'Enter') void this.playSelected();
        else if (this.data.extendedCard && (code === 'ArrowUp' || code === 'ArrowDown')) {
          this.setData({ cardScroll: Math.max(0, Math.min(this.data.cardBodyHeight - this.data.cardViewportHeight,
            this.data.cardScroll + direction * 42)) });
        } else this.move(direction, 'slider');
      }
    },
  };
}

export default createPage();

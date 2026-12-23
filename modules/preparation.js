import { canSpeakCard } from './words.js';

// A scene can contain any number of cards, but eager audio work must fit in
// the resident cache. Later cards load through the existing single-card path.
export const AUDIO_CACHE_LIMIT = 20;
export const pronunciationKey = (card) => JSON.stringify([
  card.japanese, card.reading, card.dictionaryStatus || '', card.dictionaryCandidate || '', card.dictionaryEdition || '',
  ...(card.dictionaryStatus === 'ai' ? [card.meaning || '', String(card.chinese || '').normalize('NFKC').trim(),
    card.objectDescription || '', card.supplementKey || '', card.supplementVersion || 1] : []),
]);
const abortError = () => Object.assign(new Error('操作已取消'), { name: 'AbortError' });
export function preparationError(error) {
  const text = String(error?.message || '');
  return /[\u3400-\u9fff]/.test(text) ? text.slice(0, 90) : '加载失败，点选重试。';
}

// Bound the entire operation even if a device bridge ignores cancellation.
export async function boundedPreparation(work, signal, milliseconds, timeoutMessage) {
  const controller = new AbortController();
  let timer;
  let rejectStop;
  const stopped = new Promise((_, reject) => { rejectStop = reject; });
  const cancel = () => { rejectStop(abortError()); controller.abort(); };
  signal?.addEventListener('abort', cancel);
  if (signal?.aborted) cancel();
  else timer = setTimeout(() => {
    rejectStop(new Error(timeoutMessage)); controller.abort();
  }, milliseconds);
  try {
    return await Promise.race([Promise.resolve().then(() => {
      if (controller.signal.aborted) throw abortError();
      return work(controller.signal);
    }), stopped]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    controller.abort();
  }
}

// Recognition and audio preparation overlap. Direct upstream calls stay serial;
// the verified gateway permits a bounded number of independent word requests.
export function prepareScene({ identify, prepareAudio, cancelIdentify, onCards, onPhase, onEnter,
  isAudioReady, canPrepareLocally = () => false,
  signal, timeoutMs = 75000, entryTimeoutMs = 45000, recognitionTimeoutMs = 45000, preparationTimeoutMs = 30000,
  itemTimeoutMs = 10000, concurrency = 1, preloadLimit = AUDIO_CACHE_LIMIT }) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const limit = Math.min(3, Math.max(1, Math.floor(Number(concurrency)) || 1));
    const preloadSlots = Number.isFinite(preloadLimit)
      ? Math.max(0, Math.min(AUDIO_CACHE_LIMIT, Math.floor(preloadLimit))) : AUDIO_CACHE_LIMIT;
    let cards = [], closed = false, identified = false, busy = 0, localBusy = 0;
    const jobs = new Map(), invalidations = new Map(), skipped = new Map(), queue = [];
    let timer, stageTimer, entryTimer, preparationStarted = false, entered = false;
    const key = (card) => card.id + ':' + pronunciationKey(card);
    const visibleCards = () => cards.filter((card) => card.dictionaryStatus !== 'skipped');
    const snapshot = (finished = false, error) => visibleCards().map((card, index) => {
      const job = jobs.get(key(card));
      // When a cache probe exists, a completed job is not proof that its audio
      // is still resident. Larger scenes can evict an earlier prepared clip.
      const cached = typeof isAudioReady === 'function' ? Boolean(isAudioReady(card)) : undefined;
      const ready = canSpeakCard(card) && (cached === undefined ? job?.state === 'ready' : cached);
      const evicted = canSpeakCard(card) && job?.state === 'ready' && cached === false;
      const deferred = canSpeakCard(card) && !job && index >= preloadSlots;
      const failed = !ready && (deferred || evicted || finished || job?.state === 'failed' || identified && !canSpeakCard(card));
      const incomplete = failed && card.dictionaryStatus === 'pending';
      const wordIssue = !canSpeakCard(card) && card.verificationIssue && card.pronunciationNote;
      const loadIssue = ready ? '' : incomplete ? 'word-deferred' : !canSpeakCard(card) ? 'word'
        : evicted || failed && (!job || job.state === 'pending') ? 'deferred' : failed ? 'audio' : '';
      return { ...card, loadState: ready ? 'ready' : failed ? 'failed' : job?.state || 'pending',
        loadIssue,
        ...(incomplete ? { verificationIssue: 'verification-incomplete', pronunciationNote: '核对未完成，点选继续。' } : {}),
        loadError: ready ? '' : incomplete ? '核对未完成，点选继续。' : evicted ? '发音缓存已释放，轻触重新加载。' : failed ? job?.error || wordIssue || (loadIssue === 'deferred' ? '这个词的发音尚未准备，轻触加载。'
          : error ? preparationError(error) : canSpeakCard(card) ? '发音尚未就绪，点选重试。'
            : card.verificationIssue && card.pronunciationNote || '词条尚未确认，点选重试。') : '' };
    });
    const publish = () => { if (!closed) onCards?.(snapshot()); };
    const finish = (error, cancelled = false) => {
      if (closed) return;
      const result = snapshot(true, error);
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      if (stageTimer !== undefined) clearTimeout(stageTimer);
      if (entryTimer !== undefined) clearTimeout(entryTimer);
      signal?.removeEventListener('abort', cancel);
      controller.abort();
      cancelIdentify?.();
      if (cancelled || error && !result.length) reject(error);
      else { onCards?.(result); resolve(result); }
    };
    const expire = (code, message) => finish(Object.assign(new Error(message), { code }));
    const cancel = () => finish(abortError(), true);
    const maybeFinish = () => {
      if (!closed && identified && !busy && !localBusy && !queue.length) finish();
    };
    const run = async (job) => {
      job.state = 'loading'; publish();
      try {
        await boundedPreparation((childSignal) => prepareAudio(job.card, childSignal),
          controller.signal, itemTimeoutMs, '发音加载超时，点选重试。');
        if (!closed) job.state = 'ready';
      } catch (error) {
        if (!closed) {
          job.state = 'failed'; job.error = preparationError(error);
          if (error.card) {
            invalidations.set(job.key, error.card);
            if (error.card.dictionaryStatus === 'skipped') skipped.set(job.card.id, error.card);
            cards = cards.map((card) => key(card) === job.key ? { ...error.card, id: card.id } : card);
          }
        }
      }
      publish();
    };
    const pump = () => {
      while (!closed && busy < limit && queue.length) {
        const job = queue.shift();
        if (skipped.has(job.card.id)) continue;
        // A partial publish can temporarily leave a card out of the current
        // list. Preparing it anyway is correct: the job key is content based,
        // and the snapshot reports ready once the card is back.
        busy++;
        void run(job).finally(() => {
          busy--;
          pump();
        });
      }
      maybeFinish();
    };
    const update = (incoming, final = false) => {
      if (closed) return;
      if (!preparationStarted && incoming.length) {
        // The first draft proves vision has returned. Reserve a separate, fixed
        // budget for dictionary checks and audio; later updates never renew it.
        preparationStarted = true;
        if (stageTimer !== undefined) clearTimeout(stageTimer);
        stageTimer = setTimeout(() => expire('PREPARATION_TIMEOUT', '核对与发音准备时间较长，未完成的词可点选继续。'), preparationTimeoutMs);
      }
      // A server-rejected dictionary identity must not be restored by a late
      // recognition snapshot that still carries the old matched candidate.
      for (const card of incoming) if (card.dictionaryStatus === 'skipped') skipped.set(card.id, card);
      const updated = incoming.map((card) => skipped.get(card.id) || invalidations.get(key(card)) || card);
      // Incremental lexical work can omit earlier hits or pending choices.
      // Preserve their places until the final recognition result establishes
      // the complete, deduplicated list, including after the entry deadline.
      cards = final ? updated : [...new Map([...cards, ...updated].map((card) => [card.id, card])).values()];
      for (const card of visibleCards().slice(0, preloadSlots)) {
        if (!canSpeakCard(card) || card.needsChoose || jobs.has(key(card))) continue;
        const job = { key: key(card), card, state: isAudioReady?.(card) ? 'ready' : 'pending' };
        jobs.set(job.key, job);
        if (job.state === 'ready') continue;
        // Local files and validated caches must not wait behind slow HTTPS.
        // They still pass the normal audio validation before becoming ready.
        if (canPrepareLocally(card)) {
          localBusy++;
          void run(job).finally(() => { localBusy--; maybeFinish(); });
        } else queue.push(job);
      }
      publish();
      void pump();
    };
    signal?.addEventListener('abort', cancel);
    if (signal?.aborted) { cancel(); return; }
    // Both timers remain bounded by the absolute scene deadline. A stalled
    // provider or repeated progress cannot leave the loading screen open forever.
    timer = setTimeout(() => expire('SCENE_TIMEOUT', '加载时间较长，未完成的词可点选重试。'), timeoutMs);
    stageTimer = setTimeout(() => expire('RECOGNITION_TIMEOUT', '识别时间较长，请重试。'), recognitionTimeoutMs);
    entryTimer = setTimeout(() => {
      if (closed || entered) return;
      const partial = snapshot();
      if (!partial.length) return;
      entered = true;
      // Entering the cards is a UI milestone, not cancellation or successful
      // completion. The original owner and hard timers stay in force.
      try { onEnter?.(partial); } catch (error) { finish(error); }
    }, entryTimeoutMs);
    Promise.resolve().then(() => closed ? [] : identify(
      (phase) => { if (!closed) onPhase?.(phase); }, update,
    )).then((result) => {
      if (closed) return;
      identified = true;
      onPhase?.('preparing');
      update(result, true);
    }, (error) => {
      if (closed) return;
      if (!cards.length) { finish(error); return; }
      identified = true;
      // Keep already recognized cards and finish their queued audio before entry.
      publish(); void pump();
    }).catch((error) => finish(error));
  });
}

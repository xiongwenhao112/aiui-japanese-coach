let sequence = 0;
// An ephemeral correlation ID, never an account/device identifier. Log only
// timings and counts; photographs, vocabulary, tokens and URLs are excluded.
export function createExperienceMetrics(sink = (event) =>
  console.info('[AIUI experience]', JSON.stringify(event)), clock = Date.now) {
  const started = clock();
  const traceId = `${started.toString(36)}-${(++sequence).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let firstReady = false;
  let ended = false;
  const emit = (event, data = {}) => {
    try { sink({ schema: 1, traceId, event, elapsedMs: Math.max(0, clock() - started), ...data }); }
    catch { /* Diagnostics must never interrupt a lesson. */ }
  };
  emit('start');
  return {
    traceId,
    phase(value) {
      if (!ended && ['capturing', 'recognizing', 'verifying', 'repairing', 'preparing'].includes(value)) {
        emit('phase', { phase: value });
      }
    },
    cards(cards) {
      if (!ended && !firstReady && cards.some((card) => card.loadState === 'ready')) {
        firstReady = true;
        emit('first-ready');
      }
    },
    finish(cards = [], outcome = 'complete') {
      if (ended) return;
      ended = true;
      const ready = cards.filter((card) => card.loadState === 'ready').length;
      const failures = { wordDeferred: 0, wordFailed: 0, audioDeferred: 0, audioFailed: 0 };
      let classified = true;
      for (const card of cards) {
        if (card.loadState === 'ready') continue;
        if (card.loadIssue === 'word-deferred') failures.wordDeferred++;
        else if (card.loadIssue === 'word') failures.wordFailed++;
        else if (card.loadIssue === 'deferred') failures.audioDeferred++;
        else if (card.loadIssue === 'audio') failures.audioFailed++;
        else classified = false;
      }
      // Cancellation can leave a card without a terminal loadIssue. Preserve
      // the original totals, but never invent its failure stage or claim a
      // partial breakdown is complete. Older events also omit these fields.
      emit('finish', { outcome: ['complete', 'partial', 'empty', 'cancelled', 'error'].includes(outcome) ? outcome : 'error',
        total: cards.length, ready, failed: cards.length - ready, ...(classified ? failures : {}) });
    },
  };
}

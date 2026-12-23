// Reports confirmed words back to the shared server store.
//
// Devices are isolated, so a word learned on one pair of glasses only helps the
// next one if the server keeps it. Only AI-supplemented cards (words missing
// from JMdict) are reported: dictionary matches are already server-side data.
// The server requires several confirmations before such a word can be answered
// without user confirmation.
import { boundedPreparation } from './preparation.js';

export function createLearner(settings, request = (...args) => fetch(...args)) {
  const endpoint = settings?.endpoint ? new URL(settings.endpoint) : null;
  if (!endpoint || endpoint.protocol !== 'https:') return null;
  const sent = new Set();
  const queue = [];
  let active, running = false, closed = false;
  const timeoutMs = Number.isFinite(settings.timeoutMs) && settings.timeoutMs > 0 ? settings.timeoutMs : 4000;
  const pump = () => {
    if (running || closed) return;
    let job, remaining;
    while ((job = queue.shift())) {
      remaining = job.deadline - Date.now();
      if (remaining > 0) break;
      job.finish();
    }
    if (!job) return;
    running = true;
    const controller = new AbortController();
    active = controller;
    void boundedPreparation(async (signal) => {
      const encoder = new TextEncoder();
      let index = 0;
      while (index < job.items.length && !signal.aborted) {
        const items = [];
        while (index < job.items.length && items.length < 10) {
          const next = job.items[index];
          if (encoder.encode(JSON.stringify({ schema: 1, items: [...items, next] })).length > 8 * 1024) break;
          items.push(next); index++;
        }
        if (!items.length) return;
        const response = await request(endpoint.href, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ schema: 1, items }), signal,
        });
        if (signal.aborted || response?.ok === false) return;
      }
    }, controller.signal, remaining, '词条上报超时。').catch(() => {}).finally(() => {
      if (active === controller) active = undefined;
      running = false; job.finish(); pump();
    });
  };
  const cancel = () => {
    for (const job of queue.splice(0)) job.finish();
    active?.abort();
  };
  return {
    report(cards) {
      if (closed) return;
      const items = (cards || []).filter((card) => card && card.dictionaryStatus === 'ai' &&
        card.japanese && card.reading && card.chinese)
        .map((card) => ({
          reading: String(card.reading).slice(0, 40),
          japanese: String(card.japanese).slice(0, 40),
          glossZh: String(card.chinese).slice(0, 40),
          posZh: String(card.partOfSpeech || '').slice(0, 20),
          source: 'ai',
        }))
        .filter((item) => {
          const key = `${item.reading}|${item.japanese}|${item.glossZh}`;
          if (sent.has(key)) return false;
          sent.add(key);
          return true;
        });
      if (!items.length) return;
      // A report's fixed budget starts while it is queued, not for each batch.
      // Marking sent before dispatch also prevents a failed/late write being
      // retried implicitly and counted as another independent confirmation.
      const deadline = Date.now() + timeoutMs;
      return new Promise(finish => { queue.push({ items, deadline, finish }); pump(); });
    },
    cancel,
    dispose() { closed = true; cancel(); sent.clear(); },
  };
}

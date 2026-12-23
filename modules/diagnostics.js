// Best-effort diagnostics upload for on-device debugging.
//
// Disabled unless the build injects diagnosticEndpoint. Payloads are bounded
// and capped per session; failures are swallowed so a diagnostics outage can
// never affect a lesson. The server decides whether to store the payload or
// only its byte count.

import { toHiragana } from './pronunciation.js';

export function createDiagnostics(settings, request = (...args) => fetch(...args)) {
  const endpoint = settings?.endpoint ? new URL(settings.endpoint) : null;
  if (!endpoint || endpoint.protocol !== 'https:') return null;
  const limit = settings.maxPerSession || 24;
  let sent = 0;
  return {
    get used() { return sent; },
    send(traceId, stage, data) {
      if (sent >= limit) return;
      sent++;
      const body = JSON.stringify({
        schema: 1,
        traceId: /^[a-z0-9-]{1,64}$/i.test(String(traceId || '')) ? traceId : '',
        stage: String(stage || '').slice(0, 24),
        appVersion: settings.appVersion || '',
        data,
      }).slice(0, settings.maxBytes || 12000);
      Promise.resolve()
        .then(() => request(endpoint.href, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          timeout: settings.timeoutMs || 4000,
        }))
        .catch(() => {});
    },
    // The raw vision answer is the useful artefact: it shows what the model
    // actually named, including objects that never reach the lexicon.
    vision(traceId, answer, drafts) {
      this.send(traceId, 'vision', {
        answer: String(answer || '').slice(0, 4000),
        drafts: (drafts || []).slice(0, 10).map((draft) => ({
          japanese: String(draft.japanese || '').slice(0, 40),
          reading: toHiragana(draft.reading || '').slice(0, 40),
          chinese: String(draft.chinese || '').slice(0, 40),
          meaning: String(draft.meaning || '').slice(0, 60),
          visible: draft.visible,
          confidence: draft.confidence,
        })),
      });
    },
    resolve(traceId, counts) {
      this.send(traceId, 'resolve', counts);
    },
  };
}

// One small, best-effort batch after preparation. Never upload pictures,
// vocabulary, audio, account identifiers or arbitrary caller fields.
export function createExperienceUpload(settings, request) {
  const endpoint = settings.endpoint ? new URL(settings.endpoint) : null;
  if (endpoint && (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)) {
    throw new Error('体验统计需要有效的 HTTPS 地址。');
  }
  const batches = new Map();
  const active = new Set();
  let closed = false;
  const fields = ['schema', 'traceId', 'event', 'elapsedMs', 'phase', 'outcome', 'total', 'ready', 'failed',
    'wordDeferred', 'wordFailed', 'audioDeferred', 'audioFailed'];
  return {
    record(raw) {
      if (!endpoint || closed || raw?.schema !== 1 || !/^[a-z0-9-]{1,64}$/.test(raw.traceId || '') ||
        !['start', 'phase', 'first-ready', 'finish'].includes(raw.event)) return;
      const event = Object.fromEntries(fields.filter((key) => raw[key] !== undefined).map((key) => [key, raw[key]]));
      let list = batches.get(event.traceId);
      if (!list) {
        while (batches.size >= 2) batches.delete(batches.keys().next().value);
        list = []; batches.set(event.traceId, list);
      }
      // A phase may be published repeatedly as individual words are checked.
      if (event.event === 'phase' && list.some((item) => item.event === 'phase' && item.phase === event.phase)) return;
      if (list.length < 10 || event.event === 'finish') list.push(event);
      if (event.event !== 'finish') return;
      batches.delete(event.traceId);
      if (active.size >= 2) return;
      const body = JSON.stringify({ schema: 1, appVersion: settings.appVersion, events: list });
      if (body.length > 2000) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      active.add(controller);
      Promise.resolve().then(() => request(endpoint.href, {
        method: 'POST', headers: { 'Content-Type': 'application/json',
          ...(typeof settings.token === 'string' && settings.token ? { 'X-Study-Token': settings.token } : {}) }, body,
        timeout: 5000, signal: controller.signal,
      })).catch(() => {}).finally(() => { clearTimeout(timer); active.delete(controller); });
    },
    dispose() { closed = true; batches.clear(); for (const item of active) item.abort(); active.clear(); },
  };
}

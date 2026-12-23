const PHASES = ['capturing', 'recognizing', 'verifying', 'repairing', 'preparing'];
const OUTCOMES = ['complete', 'partial', 'empty', 'cancelled', 'error'];
const FAILURE_FIELDS = ['wordDeferred', 'wordFailed', 'audioDeferred', 'audioFailed'];
const hasFailureCounts = (value) => FAILURE_FIELDS.some((key) => Object.hasOwn(value, key));
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const validFailureCounts = (value) => {
  if (!count(value.failed)) return false;
  let remaining = value.failed;
  for (const key of FAILURE_FIELDS) {
    if (!Object.hasOwn(value, key) || !count(value[key]) || value[key] > remaining) return false;
    remaining -= value[key];
  }
  return remaining === 0;
};
export const validTrace = (value) => typeof value === 'string' && /^[a-z0-9-]{1,64}$/.test(value);
const latency = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  return { count: sorted.length, p50Ms: sorted.length ? sorted[Math.ceil(sorted.length * .5) - 1] : null,
    p95Ms: sorted.length ? sorted[Math.ceil(sorted.length * .95) - 1] : null };
};
export function validateExperience(value) {
  const allowed = ['schema', 'traceId', 'event', 'elapsedMs', 'phase', 'outcome', 'total', 'ready', 'failed', 'appVersion', ...FAILURE_FIELDS];
  if (!value || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key)) ||
      value.schema !== 1 || !validTrace(value.traceId) ||
      !['start', 'phase', 'first-ready', 'finish'].includes(value.event) ||
      !Number.isSafeInteger(value.elapsedMs) || value.elapsedMs < 0 || value.elapsedMs > 600000 ||
      (value.appVersion !== undefined && (typeof value.appVersion !== 'string' || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value.appVersion)))) return false;
  if (value.event === 'phase' ? !PHASES.includes(value.phase) : value.phase !== undefined) return false;
  if (value.event === 'finish') {
    if (!OUTCOMES.includes(value.outcome) || !['total', 'ready', 'failed'].every((key) =>
      count(value[key])) || value.ready > value.total || value.failed > value.total ||
      value.ready !== value.total - value.failed) return false;
    if (hasFailureCounts(value) && !validFailureCounts(value)) return false;
  } else if (['outcome', 'total', 'ready', 'failed'].some((key) => value[key] !== undefined) || hasFailureCounts(value)) return false;
  return true;
}
export function parseExperienceBatch(value) {
  if (!value || !Object.hasOwn(value, 'events')) return validateExperience(value) ? [value] : null;
  if (Object.keys(value).some((key) => !['schema', 'appVersion', 'events'].includes(key)) ||
      value.schema !== 1 || typeof value.appVersion !== 'string' || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value.appVersion) ||
      !Array.isArray(value.events) || !value.events.length || value.events.length > 12) return null;
  if (!value.events.every((event) => validateExperience(event) && event.traceId === value.events[0].traceId &&
      (event.appVersion === undefined || event.appVersion === value.appVersion))) return null;
  return value.events.map((event) => ({ ...event, appVersion: value.appVersion }));
}
// Bounded, process-local aggregates. IDs are joining keys only, never exported.
export function createVerifiedMetrics({ clock = Date.now, windowMs = 900000, maxRecords = 4096 } = {}) {
  const startedAt = clock();
  const records = [], traces = new Map();
  const counters = { speechRequests: 0, speechErrors: 0, experienceEvents: 0, experienceRejected: 0 };
  let droppedRecords = 0;
  function prune() {
    const cutoff = clock() - windowMs;
    while (records.length && records[0].at < cutoff) records.shift();
    for (const [key, trace] of traces) if (trace.at < cutoff) traces.delete(key);
  }
  function record(value) {
    prune();
    records.push({ ...value, at: clock() });
    if (records.length > maxRecords) { records.shift(); droppedRecords++; }
  }
  return {
    speech(value) {
      counters.speechRequests++;
      if (value.status >= 400) counters.speechErrors++;
      record({ kind: 'speech', status: value.status, elapsedMs: value.elapsedMs,
        cache: ['hit', 'miss', 'shared'].includes(value.cache) ? value.cache : 'none' });
    },
    rejectedExperience() { counters.experienceRejected++; },
    experience(value) {
      prune();
      counters.experienceEvents++;
      let trace = traces.get(value.traceId);
      if (!trace) {
        if (traces.size >= 1024) traces.delete(traces.keys().next().value);
        trace = { at: clock(), seen: new Set() };
        traces.set(value.traceId, trace);
      }
      const key = value.event === 'phase' ? `phase:${value.phase}` : value.event;
      if (trace.seen.has(key)) return false;
      trace.seen.add(key);
      record({ kind: 'experience', event: value.event, elapsedMs: value.elapsedMs,
        phase: value.phase, outcome: value.outcome, total: value.total, ready: value.ready, failed: value.failed,
        ...(value.event === 'finish' && validFailureCounts(value)
          ? Object.fromEntries(FAILURE_FIELDS.map((key) => [key, value[key]])) : {}) });
      return true;
    },
    snapshot() {
      prune();
      const speech = records.filter((item) => item.kind === 'speech');
      const experiences = records.filter((item) => item.kind === 'experience');
      const finished = experiences.filter((item) => item.event === 'finish');
      const classified = finished.filter((item) => Object.hasOwn(item, 'wordDeferred'));
      const unclassified = finished.filter((item) => !Object.hasOwn(item, 'wordDeferred'));
      const success = speech.filter((item) => item.status === 200);
      const counts = { requests: speech.length, success: success.length,
        errors: speech.filter((item) => item.status >= 400).length,
        serverErrors: speech.filter((item) => item.status >= 500).length,
        rateLimited: speech.filter((item) => item.status === 429).length,
        cancelled: speech.filter((item) => item.status === 499).length };
      const cache = Object.fromEntries(['hit', 'miss', 'shared'].map((key) =>
        [key, latency(success.filter((item) => item.cache === key).map((item) => item.elapsedMs))]));
      return { schema: 1, service: 'aiui-verified-speech', startedAt, observedAt: clock(),
        windowMs, retainedRecords: records.length, maxRecords, droppedRecords,
        counters: { ...counters }, speech: { ...counts, latency: latency(speech.map((item) => item.elapsedMs)),
          successfulLatency: latency(success.map((item) => item.elapsedMs)), cache,
          cacheHitRate: success.length ? cache.hit.count / success.length : null },
        experience: { source: 'ink-runtime-unverified-device', starts: experiences.filter((item) => item.event === 'start').length,
          finishes: finished.length, outcomes: Object.fromEntries(OUTCOMES.map((key) =>
            [key, finished.filter((item) => item.outcome === key).length])),
          firstReady: latency(experiences.filter((item) => item.event === 'first-ready').map((item) => item.elapsedMs)),
          completion: latency(finished.filter((item) => ['complete', 'partial'].includes(item.outcome)).map((item) => item.elapsedMs)),
          phaseElapsed: Object.fromEntries(PHASES.map((key) => [key, latency(experiences.filter((item) =>
            item.event === 'phase' && item.phase === key).map((item) => item.elapsedMs))])),
          ready: finished.reduce((sum, item) => sum + item.ready, 0),
          total: finished.reduce((sum, item) => sum + item.total, 0),
          // Missing fields from old clients or unfinished states mean unknown,
          // not zero failures. Counts share the same bounded observation window.
          failureBreakdown: { classifiedFinishes: classified.length, unclassifiedFinishes: unclassified.length,
            unclassifiedFailed: unclassified.reduce((sum, item) => sum + item.failed, 0),
            ...Object.fromEntries(FAILURE_FIELDS.map((key) => [key,
              classified.reduce((sum, item) => sum + item[key], 0)])) } } };
    },
  };
}

import { createReadStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { percentile } from './accuracy-report.mjs';

const OUTCOMES = ['complete', 'partial', 'empty', 'error', 'cancelled'];
const CACHES = ['hit', 'miss', 'shared', 'unknown'];
const PHASES = ['capturing', 'recognizing', 'verifying', 'repairing', 'preparing'];
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const duration = (value) => Number.isFinite(value) && value >= 0;
const identifier = (value) => typeof value === 'string' && value.length > 0 && value.length <= 128;
const ratio = (a, b) => b ? a / b : null;
const stats = (values, eligible) => ({ samples: values.length, missing: eligible - values.length,
  p50: percentile(values, 0.5), p95: percentile(values, 0.95) });

function parseLogObject(source) {
  // Official Ink console exports append CSS console-format arguments after
  // the JSON value. Locate its balanced end without parsing any trailing text.
  if (!source.startsWith('{')) throw new Error('Missing JSON object');
  const stack = [];
  let quoted = false, escaped = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') { quoted = true; continue; }
    if (char === '{' || char === '[') stack.push(char);
    if (char === '}' || char === ']') {
      if (stack.pop() !== (char === '}' ? '{' : '[')) throw new Error('Unbalanced JSON');
      if (!stack.length) return JSON.parse(source.slice(0, i + 1));
    }
  }
  throw new Error('Incomplete JSON');
}

// The collector stores only allow-listed counts, statuses and timings. IDs are
// transient joining keys; neither IDs nor source lines enter the report.
export function createExperienceReportCollector() {
  const traces = new Map(), gatewayRequests = new Map(), clientReadyEvents = [];
  const diagnostics = { lines: 0, ignoredLines: 0, malformedEvents: 0,
    duplicateStarts: 0, duplicateFirstReady: 0, duplicateFinishes: 0,
    duplicateGatewayRequests: 0, inconsistentFirstReady: 0 };

  function addExperience(value) {
    if (value?.schema !== 1 || !identifier(value.traceId) ||
        !duration(value.elapsedMs) || !['start', 'phase', 'first-ready', 'finish'].includes(value.event)) {
      // Old page-level {stage: ...} logs have no trace and must not be counted
      // as a second run or guessed into the newest active trace.
      if (value && typeof value.stage === 'string' && !value.event) diagnostics.ignoredLines++;
      else diagnostics.malformedEvents++;
      return;
    }
    if (value.event === 'phase' && !PHASES.includes(value.phase)) { diagnostics.malformedEvents++; return; }
    if (value.event === 'finish' && (!OUTCOMES.includes(value.outcome) ||
      !count(value.total) || !count(value.ready) || value.ready > value.total ||
      (value.failed != null && (!count(value.failed) || value.failed !== value.total - value.ready)))) {
      diagnostics.malformedEvents++; return;
    }
    if (!traces.has(value.traceId)) traces.set(value.traceId,
      { sample: traces.size + 1, hasStart: false, firstReadyMs: null, finish: null });
    const trace = traces.get(value.traceId);
    if (value.event === 'start') {
      if (trace.hasStart) diagnostics.duplicateStarts++;
      trace.hasStart = true;
    } else if (value.event === 'first-ready') {
      if (trace.firstReadyMs != null) diagnostics.duplicateFirstReady++;
      // Reordered log exports can place first-ready after finish. A minimum
      // still represents the earliest observed event, not a fabricated time.
      trace.firstReadyMs = trace.firstReadyMs == null ? value.elapsedMs : Math.min(trace.firstReadyMs, value.elapsedMs);
    } else if (value.event === 'finish') {
      if (trace.finish) { diagnostics.duplicateFinishes++; return; }
      trace.finish = { outcome: value.outcome, total: value.total, ready: value.ready,
        failed: value.total - value.ready, elapsedMs: value.elapsedMs };
    }
  }

  function addGateway(value) {
    if (value?.stage === 'ready' && !value.event) {
      if (!duration(value.elapsedMs) || !CACHES.includes(value.cache)) {
        diagnostics.malformedEvents++; return;
      }
      // Current client telemetry has no request/trace ID. Do not guess which
      // server event it belongs to or deduplicate identical durations.
      clientReadyEvents.push({ cache: value.cache, elapsedMs: value.elapsedMs });
      return;
    }
    if (value?.event !== 'speech' || !identifier(value.requestId) ||
      !Number.isInteger(value.status) || value.status < 100 || value.status > 599 ||
      !duration(value.elapsedMs) || (value.cache != null && !CACHES.includes(value.cache))) {
      diagnostics.malformedEvents++; return;
    }
    if (gatewayRequests.has(value.requestId)) { diagnostics.duplicateGatewayRequests++; return; }
    gatewayRequests.set(value.requestId, { status: value.status, cache: value.cache || 'unknown', elapsedMs: value.elapsedMs });
  }

  function addLine(line) {
    diagnostics.lines++;
    const experienceMarker = '[AIUI experience]', gatewayMarker = '[AIUI speech gateway]';
    const experienceAt = line.indexOf(experienceMarker), gatewayAt = line.indexOf(gatewayMarker);
    let type, source;
    if (experienceAt >= 0) { type = 'experience'; source = line.slice(experienceAt + experienceMarker.length).trim(); }
    else if (gatewayAt >= 0) { type = 'gateway'; source = line.slice(gatewayAt + gatewayMarker.length).trim(); }
    else {
      source = line.trim();
      if (!source.startsWith('{')) { diagnostics.ignoredLines++; return; }
    }
    let value;
    try { value = parseLogObject(source); }
    catch {
      if (type) diagnostics.malformedEvents++; else diagnostics.ignoredLines++;
      return;
    }
    if (!type) {
      // verified-server's current default logger emits standalone JSON.
      if (value?.event === 'speech') type = 'gateway';
      else { diagnostics.ignoredLines++; return; }
    }
    if (type === 'experience') addExperience(value);
    else addGateway(value);
  }

  function report() {
    let inconsistent = 0;
    const perTrace = [...traces.values()].map((trace) => {
      let firstReadyMs = trace.firstReadyMs;
      if (firstReadyMs != null && trace.finish && firstReadyMs > trace.finish.elapsedMs) {
        inconsistent++;
        firstReadyMs = null;
      }
      return { sample: trace.sample, hasStart: trace.hasStart, outcome: trace.finish?.outcome || null,
        total: trace.finish?.total ?? null, ready: trace.finish?.ready ?? null,
        failed: trace.finish?.failed ?? null,
        readyRatio: trace.finish ? ratio(trace.finish.ready, trace.finish.total) : null,
        firstReadyMs, finishMs: trace.finish?.elapsedMs ?? null };
    });
    const finished = perTrace.filter((trace) => trace.outcome);
    const outcomes = Object.fromEntries(OUTCOMES.map((outcome) => [outcome, finished.filter((trace) => trace.outcome === outcome).length]));
    const timings = (items) => ({
      firstReady: stats(items.flatMap((item) => item.firstReadyMs == null ? [] : [item.firstReadyMs]), items.length),
      finish: stats(items.flatMap((item) => item.finishMs == null ? [] : [item.finishMs]), items.length),
    });
    const total = finished.reduce((sum, trace) => sum + trace.total, 0);
    const ready = finished.reduce((sum, trace) => sum + trace.ready, 0);
    const requests = [...gatewayRequests.values()];
    const successes = requests.filter((request) => request.status >= 200 && request.status < 300);
    const cacheSummary = (items) => {
      const cacheCounts = Object.fromEntries(CACHES.map((cache) =>
        [cache, items.filter((item) => item.cache === cache).length]));
      return {
        cache: cacheCounts,
        cacheHitRateAmongKnown: ratio(cacheCounts.hit, cacheCounts.hit + cacheCounts.miss + cacheCounts.shared),
        elapsedMs: stats(items.map((item) => item.elapsedMs), items.length),
        elapsedMsByCache: Object.fromEntries(CACHES.map((cache) => {
          const subset = items.filter((item) => item.cache === cache);
          return [cache, stats(subset.map((item) => item.elapsedMs), subset.length)];
        })),
      };
    };
    return {
      schemaVersion: 1,
      scope: 'Operational timing/count aggregation only; not photo accuracy, human audio review or physical first-sound evidence.',
      diagnostics: { ...diagnostics, inconsistentFirstReady: inconsistent },
      experience: {
        traces: perTrace.length, startsObserved: perTrace.filter((trace) => trace.hasStart).length,
        missingStart: perTrace.filter((trace) => !trace.hasStart).length,
        finished: finished.length, unfinished: perTrace.length - finished.length,
        outcomes,
        outcomeRatesAmongFinished: Object.fromEntries(OUTCOMES.map((outcome) => [outcome, ratio(outcomes[outcome], finished.length)])),
        finalCards: { total, ready, failed: total - ready, readyRatio: ratio(ready, total) },
        timings: timings(perTrace),
        timingsByOutcome: Object.fromEntries(OUTCOMES.map((outcome) =>
          [outcome, timings(perTrace.filter((trace) => trace.outcome === outcome))])),
        perTrace,
      },
      gateway: {
        client: { readyEvents: clientReadyEvents.length, errors: null, successRate: null,
          ...cacheSummary(clientReadyEvents) },
        server: {
          requests: requests.length, successes: successes.length, errors: requests.length - successes.length,
          successRate: ratio(successes.length, requests.length),
          ...cacheSummary(requests),
          elapsedMsByResult: Object.fromEntries(['success', 'error'].map((result) => {
            const subset = requests.filter((request) => ((request.status >= 200 && request.status < 300) ? 'success' : 'error') === result);
            return [result, stats(subset.map((request) => request.elapsedMs), subset.length)];
          })),
        },
      },
      notes: [
        'A missing finish leaves a trace unfinished; it is not inferred as success, error or cancellation.',
        'Final ready ratio covers cards in observed final snapshots only; it excludes unfinished snapshots and measures availability, not correctness.',
        'Outcome rates include complete, partial, empty, error and cancelled in the finished denominator.',
        'Overall finish timings include failures and cancellations; use by-outcome timings when comparing successful latency.',
        'First-ready is the first ready-card event, not page entry or actual speaker sound.',
        'Gateway elapsed time covers a logged HTTP speech operation, not glasses playback or end-to-end photo recognition.',
        'Gateway hit/miss/shared refer to server cache; they do not establish the glasses cold/warm state.',
        'Client-ready events and server requests are separate observations, never summed as user operations.',
        'Current client-ready events lack request IDs and failure logs: repeated exports cannot be deduplicated and client success/failure rate is unknown.',
        'Duplicate terminal records use the first valid record; repeated log exports do not add completions.',
        'Trace/request IDs, vocabulary, images, credentials, URLs and raw log messages are omitted.',
      ],
    };
  }
  return { addLine, report };
}

export function buildExperienceReport(text) {
  const collector = createExperienceReportCollector();
  if (text) for (const line of text.split(/\r?\n/)) if (line.trim()) collector.addLine(line);
  return collector.report();
}

const percentage = (value) => value == null ? '待测' : `${(value * 100).toFixed(1)}%`;
const latency = (metric) => `P50 ${metric.p50 ?? '待测'} ms; P95 ${metric.p95 ?? '待测'} ms; samples ${metric.samples}; missing ${metric.missing}`;
export function formatExperienceReport(report) {
  const { experience, gateway } = report;
  const lines = [
    'AIUI operational statistics (no raw content)',
    `Traces ${experience.traces}; finished ${experience.finished}; unfinished ${experience.unfinished}; missing start ${experience.missingStart}`,
    `Outcomes: ${OUTCOMES.map((outcome) => `${outcome}=${experience.outcomes[outcome]}`).join(', ')}`,
    `Final ready: ${experience.finalCards.ready}/${experience.finalCards.total} (${percentage(experience.finalCards.readyRatio)})`,
    `First ready: ${latency(experience.timings.firstReady)}`,
    `Finish (all outcomes): ${latency(experience.timings.finish)}`,
  ];
  for (const outcome of OUTCOMES) lines.push(`Finish (${outcome}): ${latency(experience.timingsByOutcome[outcome].finish)}`);
  for (const trace of experience.perTrace) {
    lines.push(`Sample ${trace.sample}: ${trace.outcome || 'unfinished'}; ready ${trace.ready ?? '待测'}/${trace.total ?? '待测'} (${percentage(trace.readyRatio)}); first-ready ${trace.firstReadyMs ?? '待测'} ms; finish ${trace.finishMs ?? '待测'} ms`);
  }
  lines.push(`Gateway client: ready events ${gateway.client.readyEvents}; failure rate unavailable`,
    `Gateway server: requests ${gateway.server.requests}; successes ${gateway.server.successes}; errors ${gateway.server.errors}`);
  for (const [source, summary] of Object.entries(gateway)) {
    lines.push(`Gateway ${source} cache: ${CACHES.map((cache) => `${cache}=${summary.cache[cache]}`).join(', ')}; hit rate ${percentage(summary.cacheHitRateAmongKnown)}`,
      `Gateway ${source} elapsed: ${latency(summary.elapsedMs)}`);
    for (const cache of CACHES) lines.push(`Gateway ${source} ${cache}: ${latency(summary.elapsedMsByCache[cache])}`);
  }
  return `${lines.join('\n')}\n\n${report.notes.join('\n')}\n`;
}

export async function runCli(args = process.argv.slice(2)) {
  if (!(args.length === 1 || (args.length === 3 && args[1] === '--json'))) {
    throw new Error('Usage: node tools/experience-report.mjs <combined.log> [--json <report.json>]');
  }
  const collector = createExperienceReportCollector();
  try {
    const lines = createInterface({ input: createReadStream(resolve(args[0]), { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of lines) if (line.trim()) collector.addLine(line);
  } catch { throw new Error('Unable to read the supplied log file. No source content was printed.'); }
  const report = collector.report();
  if (args[2]) {
    try { await writeFile(resolve(args[2]), `${JSON.stringify(report, null, 2)}\n`); }
    catch { throw new Error('Unable to write the aggregate report. No source content was printed.'); }
  }
  process.stdout.write(formatExperienceReport(report));
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch((error) => { console.error(error.message); process.exitCode = 1; });
}

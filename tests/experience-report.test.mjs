import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { buildExperienceReport, createExperienceReportCollector, formatExperienceReport } from '../tools/experience-report.mjs';

const event = (traceId, event, elapsedMs, extra = {}) =>
  `[AIUI experience] ${JSON.stringify({ schema: 1, traceId, event, elapsedMs, ...extra })}`;
const finish = (id, outcome, ready, total, elapsedMs = 2000) =>
  event(id, 'finish', elapsedMs, { outcome, ready, total, failed: total - ready });
const gateway = (id, cache, elapsedMs = 300, status = 200) =>
  `[AIUI speech gateway] ${JSON.stringify({ event: 'speech', requestId: id, status, cache, elapsedMs })}`;
const combine = (...lines) => buildExperienceReport(lines.join('\n'));

test('empty and unrelated logs return null ratios and latency, never zero or invented completions', () => {
  const report = combine('ordinary log', '{"stage":"unrelated","word":"secret-vocabulary"}');
  assert.equal(report.experience.traces, 0);
  assert.equal(report.experience.finalCards.readyRatio, null);
  assert.equal(report.experience.timings.finish.p50, null);
  assert.equal(report.gateway.server.successRate, null);
  assert.equal(report.gateway.server.elapsedMs.p95, null);
  assert.equal(report.gateway.server.cacheHitRateAmongKnown, null);
  assert.doesNotMatch(JSON.stringify(report), /secret-vocabulary|ordinary log/);
});

test('unfinished traces retain null final snapshots even if a ready-card event arrived', () => {
  const report = combine(event('a', 'start', 0), event('a', 'first-ready', 900),
    event('b', 'start', 0), event('b', 'phase', 200, { phase: 'recognizing' }));
  assert.equal(report.experience.traces, 2);
  assert.equal(report.experience.finished, 0);
  assert.equal(report.experience.unfinished, 2);
  assert.equal(report.experience.perTrace[0].ready, null);
  assert.equal(report.experience.perTrace[0].readyRatio, null);
  assert.equal(report.experience.timings.firstReady.samples, 1);
  assert.equal(report.experience.timings.firstReady.missing, 1);
  assert.equal(report.experience.timings.finish.samples, 0);
});

test('terminal events are deduplicated and cannot overwrite the first valid outcome or inflate cards', () => {
  const report = combine(event('a', 'start', 0), event('a', 'start', 0),
    event('a', 'first-ready', 500), event('a', 'first-ready', 500),
    finish('a', 'partial', 2, 3), finish('a', 'partial', 2, 3),
    finish('a', 'complete', 3, 3, 6000));
  assert.equal(report.experience.finished, 1);
  assert.equal(report.experience.outcomes.partial, 1);
  assert.equal(report.experience.outcomes.complete, 0);
  assert.equal(report.experience.finalCards.readyRatio, 2 / 3);
  assert.equal(report.experience.timings.finish.p50, 2000);
  assert.equal(report.diagnostics.duplicateStarts, 1);
  assert.equal(report.diagnostics.duplicateFirstReady, 1);
  assert.equal(report.diagnostics.duplicateFinishes, 2);
});

test('error, cancelled and empty remain in outcome denominators; timings separate successes from early stops', () => {
  const report = combine(finish('a', 'complete', 2, 2, 5000),
    finish('b', 'partial', 1, 2, 45000), finish('c', 'error', 0, 1, 4000),
    finish('d', 'cancelled', 0, 0, 100), finish('e', 'empty', 0, 0, 900));
  assert.equal(report.experience.finished, 5);
  assert.equal(report.experience.missingStart, 5);
  for (const outcome of ['complete', 'partial', 'error', 'cancelled', 'empty']) {
    assert.equal(report.experience.outcomes[outcome], 1);
    assert.equal(report.experience.outcomeRatesAmongFinished[outcome], 0.2);
  }
  assert.equal(report.experience.finalCards.readyRatio, 3 / 5);
  assert.equal(report.experience.timings.finish.p50, 4000);
  assert.equal(report.experience.timingsByOutcome.complete.finish.p50, 5000);
  assert.equal(report.experience.timingsByOutcome.cancelled.finish.p50, 100);
  assert.equal(report.experience.perTrace[3].readyRatio, null);
});

test('gateway supports prefixed and native bare events, deduplicates requests and keeps unknown cache failures', () => {
  const raw = JSON.stringify({ event: 'speech', requestId: 'bare', cache: 'miss', elapsedMs: 6000, status: 200 });
  const report = combine(gateway('h', 'hit', 40), gateway('s', 'shared', 2000), raw,
    gateway('f', undefined, 3000, 503), gateway('h', 'hit', 40));
  assert.deepEqual(report.gateway.server.cache, { hit: 1, miss: 1, shared: 1, unknown: 1 });
  assert.equal(report.gateway.server.requests, 4);
  assert.equal(report.gateway.server.errors, 1);
  assert.equal(report.gateway.server.successRate, 3 / 4);
  assert.equal(report.gateway.server.cacheHitRateAmongKnown, 1 / 3);
  assert.equal(report.gateway.server.elapsedMsByCache.hit.p95, 40);
  assert.equal(report.gateway.server.elapsedMsByResult.error.p50, 3000);
  assert.equal(report.diagnostics.duplicateGatewayRequests, 1);
});

test('client-ready events and server requests stay separate; client errors and deduplication cannot be guessed', () => {
  const ready = '[AIUI speech gateway] {"stage":"ready","cache":"hit","elapsedMs":80}';
  const report = combine(ready, ready, gateway('same-operation', 'hit', 40));
  assert.equal(report.gateway.client.readyEvents, 2, 'Without IDs identical times may represent two real ready events');
  assert.equal(report.gateway.client.cache.hit, 2);
  assert.equal(report.gateway.client.elapsedMs.p50, 80);
  assert.equal(report.gateway.client.errors, null);
  assert.equal(report.gateway.client.successRate, null);
  assert.equal(report.gateway.server.requests, 1);
  assert.equal(report.gateway.server.cache.hit, 1);
  assert.equal(report.gateway.server.elapsedMs.p50, 40);
  assert.equal(report.experience.traces, 0, 'Neither gateway layer establishes a user photo operation');
});

test('malformed data and old page-level logs do not create fake traces or expose raw content', () => {
  const report = combine('[AIUI experience] {"broken":"private-photo"',
    '[AIUI experience] {"stage":"capture-to-ready-cards","elapsedMs":123,"ready":5,"total":5}',
    finish('bad', 'complete', 3, 2),
    event('negative', 'start', -1),
    event('unknown-phase', 'phase', 0, { phase: 'sensitive-user-word' }),
    gateway('bad-gateway', 'private-token', 10),
    '[AIUI speech gateway] invalid secret-url',
    event('valid', 'start', 0, { photograph: 'private-photo', token: 'private-token' }),
    finish('valid', 'complete', 1, 1));
  assert.equal(report.experience.traces, 1);
  assert.equal(report.experience.finished, 1);
  assert.equal(report.gateway.server.requests, 0);
  assert.equal(report.diagnostics.malformedEvents, 6);
  assert.equal(report.diagnostics.ignoredLines, 1);
  const serialized = JSON.stringify(report) + formatExperienceReport(report);
  assert.doesNotMatch(serialized, /private-photo|private-token|secret-url|sensitive-user-word|"valid"|"traceId"|"requestId"/);
});

test('reordered first-ready remains measurable but impossible post-finish time is excluded', () => {
  const report = combine(finish('a', 'complete', 1, 1, 1000), event('a', 'first-ready', 800),
    finish('b', 'error', 0, 1, 500), event('b', 'first-ready', 900));
  assert.equal(report.experience.perTrace[0].firstReadyMs, 800);
  assert.equal(report.experience.perTrace[1].firstReadyMs, null);
  assert.equal(report.experience.timings.firstReady.p50, 800);
  assert.equal(report.diagnostics.inconsistentFirstReady, 1);
});

test('collector reports are idempotent and keep safe ordinal samples instead of correlation IDs', () => {
  const collector = createExperienceReportCollector();
  collector.addLine(finish('sensitive-identifier', 'complete', 1, 1));
  assert.deepEqual(collector.report(), collector.report());
  assert.equal(collector.report().experience.perTrace[0].sample, 1);
  assert.doesNotMatch(JSON.stringify(collector.report()), /sensitive-identifier/);
});

test('official Ink console formatting suffixes do not discard valid events or expose extra arguments', () => {
  const report = combine(
    event('ink-a', 'start', 0, { ignored: 'quoted } brace and \\" quote' }) + ' color: inherit background: inherit; color: inherit',
    finish('ink-a', 'complete', 1, 1, 1000) + ' color: inherit',
    '[AIUI speech gateway] {"stage":"ready","elapsedMs":30,"cache":"hit"} color: inherit private-extra',
  );
  assert.equal(report.experience.finished, 1);
  assert.equal(report.gateway.client.cache.hit, 1);
  assert.equal(report.diagnostics.malformedEvents, 0);
  assert.doesNotMatch(JSON.stringify(report), /private-extra|quoted|inherit/);
});

test('CLI streams a supplied log and emits only safe aggregate JSON and statistics', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'aiui-experience-report-'));
  try {
    const log = join(temporary, 'events.log'), output = join(temporary, 'report.json');
    await writeFile(log, [event('one', 'start', 0), finish('one', 'complete', 1, 1),
      gateway('server-id', 'hit', 25), 'unrelated sensitive-source-line'].join('\n'));
    const stdout = execFileSync(process.execPath, [fileURLToPath(new URL('../tools/experience-report.mjs', import.meta.url)),
      log, '--json', output], { encoding: 'utf8' });
    const raw = await readFile(output, 'utf8'), report = JSON.parse(raw);
    assert.equal(report.experience.finished, 1);
    assert.equal(report.gateway.server.cache.hit, 1);
    assert.doesNotMatch(stdout + raw, /server-id|sensitive-source-line|"one"/);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

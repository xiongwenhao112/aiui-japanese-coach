import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExperienceMetrics } from '../modules/experience-metrics.js';
import { createVerifiedMetrics, parseExperienceBatch, validateExperience } from '../speech-service/verified-metrics.mjs';

const breakdown = () => ({ wordDeferred: 1, wordFailed: 1, audioDeferred: 1, audioFailed: 1 });
const finish = () => ({ schema: 1, traceId: 'fixture-1', event: 'finish', elapsedMs: 45000,
  outcome: 'partial', total: 5, ready: 1, failed: 4 });
const batch = (event) => ({ schema: 1, appVersion: '0.8.1', events: [event] });

test('old finish events remain accepted while new complete breakdowns are preserved', () => {
  const legacy = finish();
  const current = { ...finish(), ...breakdown() };
  assert.deepEqual(parseExperienceBatch(legacy), [legacy]);
  assert.deepEqual(parseExperienceBatch(current), [current]);
  assert.deepEqual(parseExperienceBatch(batch(legacy)), [{ ...legacy, appVersion: '0.8.1' }]);
  assert.deepEqual(parseExperienceBatch(batch(current)), [{ ...current, appVersion: '0.8.1' }]);
  const empty = { ...current, outcome: 'empty', total: 0, ready: 0, failed: 0,
    wordDeferred: 0, wordFailed: 0, audioDeferred: 0, audioFailed: 0 };
  assert.equal(validateExperience(empty), true);
});

test('new counts must be complete safe integers with consistent totals and belong only to finish', () => {
  const current = { ...finish(), ...breakdown() };
  const invalid = [
    { ...finish(), wordDeferred: 4 },
    { ...current, total: 4 },
    { ...current, ready: 2 },
    { ...current, failed: 5 },
    { ...current, wordDeferred: 0 },
    { ...current, wordDeferred: 2 },
    { ...current, word: 'private term' },
    { ...current, photo: 'private photo' },
    { ...current, otherFailed: 0 },
  ];
  for (const key of Object.keys(breakdown())) {
    const missing = { ...current }; delete missing[key]; invalid.push(missing);
    for (const value of [undefined, null, -1, 0.5, 11, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, {}]) {
      invalid.push({ ...current, [key]: value });
    }
  }
  for (const event of ['start', 'phase', 'first-ready']) {
    const initial = { schema: 1, traceId: 'fixture-1', event, elapsedMs: 0,
      ...(event === 'phase' ? { phase: 'preparing' } : {}) };
    invalid.push({ ...initial, ...breakdown() });
    invalid.push({ ...initial, wordDeferred: undefined });
  }
  for (const event of invalid) {
    assert.equal(validateExperience(event), false);
    assert.equal(parseExperienceBatch(event), null);
    assert.equal(parseExperienceBatch(batch(event)), null, 'A bad finish must reject the whole batch');
  }
});

test('new five-state runtime counts aggregate once and old unclassified failures remain explicitly unknown', () => {
  const events = [];
  const recorder = createExperienceMetrics((event) => events.push(event), () => 0);
  recorder.finish([
    { loadState: 'ready', chinese: 'private term', photo: 'private photo' },
    { loadState: 'failed', loadIssue: 'word-deferred' },
    { loadState: 'failed', loadIssue: 'word' },
    { loadState: 'failed', loadIssue: 'deferred' },
    { loadState: 'failed', loadIssue: 'audio', loadError: 'https://private.example?token=secret' },
  ], 'partial');
  const metrics = createVerifiedMetrics();
  const parsed = parseExperienceBatch({ schema: 1, appVersion: '0.8.1', events });
  assert(parsed);
  for (const event of parsed) assert.equal(metrics.experience(event), true);
  assert.equal(metrics.experience(parsed.at(-1)), false);
  const legacy = { ...finish(), traceId: 'legacy-1', total: 2, ready: 1, failed: 1 };
  assert.equal(metrics.experience(legacy), true);
  // A start without a finish never supplies success/failure counts.
  metrics.experience({ schema: 1, traceId: 'unfinished-1', event: 'start', elapsedMs: 0 });
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.experience.finishes, 2);
  assert.equal(snapshot.experience.total, 7);
  assert.equal(snapshot.experience.ready, 2);
  assert.deepEqual(snapshot.experience.failureBreakdown, {
    classifiedFinishes: 1, unclassifiedFinishes: 1, unclassifiedFailed: 1, ...breakdown(),
  });
  assert.doesNotMatch(JSON.stringify(snapshot), /private|secret|https|traceId|legacy-1|unfinished-1/);
});

test('classification aggregates share record expiry and never retain vocabulary or arbitrary extra fields', () => {
  let now = 0;
  const metrics = createVerifiedMetrics({ clock: () => now, windowMs: 100, maxRecords: 2 });
  metrics.experience({ ...finish(), ...breakdown(), word: 'private', photo: 'secret' });
  assert.equal(metrics.snapshot().experience.failureBreakdown.wordDeferred, 1);
  assert.doesNotMatch(JSON.stringify(metrics.snapshot()), /private|secret/);
  now = 101;
  const empty = metrics.snapshot();
  assert.equal(empty.experience.finishes, 0);
  assert.deepEqual(empty.experience.failureBreakdown, {
    classifiedFinishes: 0, unclassifiedFinishes: 0, unclassifiedFailed: 0,
    wordDeferred: 0, wordFailed: 0, audioDeferred: 0, audioFailed: 0,
  });
});

test('finish accepts more than ten cards and uses safe arithmetic rather than a product count cap', () => {
  for (const total of [11, 47, 1000, Number.MAX_SAFE_INTEGER]) {
    const value={...finish(),total,ready:total-11,failed:11,
      wordDeferred:11,wordFailed:0,audioDeferred:0,audioFailed:0};
    assert.equal(validateExperience(value),true);
    assert.equal(parseExperienceBatch(batch(value))[0].total,total);
  }
  const large={...finish(),total:Number.MAX_SAFE_INTEGER,ready:0,failed:Number.MAX_SAFE_INTEGER,
    wordDeferred:Number.MAX_SAFE_INTEGER-1,wordFailed:1,audioDeferred:0,audioFailed:0};
  assert.equal(validateExperience(large),true);
  for(const invalid of [
    {...large,wordFailed:2}, {...large,ready:1}, {...large,total:Number.MAX_SAFE_INTEGER+1},
    {...large,failed:Number.MAX_SAFE_INTEGER+1}, {...large,ready:.5}, {...large,total:Infinity},
    {...large,failed:-1}, {...large,wordDeferred:Number.MAX_SAFE_INTEGER+1},
  ])assert.equal(validateExperience(invalid),false);
});

test('more than ten actual cards retain their complete failure breakdown in server aggregates', () => {
  const events=[];
  const cards=Array.from({length:47},(_,index)=>index<21?{loadState:'ready'}
    :{loadState:'failed',loadIssue:index<33?'word-deferred':'audio'});
  createExperienceMetrics(event=>events.push(event),()=>0).finish(cards,'partial');
  const parsed=parseExperienceBatch({schema:1,appVersion:'0.8.0',events});assert(parsed);
  const metrics=createVerifiedMetrics();for(const event of parsed)metrics.experience(event);
  const result=metrics.snapshot().experience;
  assert.equal(result.total,47);assert.equal(result.ready,21);
  assert.equal(result.failureBreakdown.wordDeferred,12);assert.equal(result.failureBreakdown.audioFailed,14);
});

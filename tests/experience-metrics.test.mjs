import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExperienceMetrics } from '../modules/experience-metrics.js';

test('experience trace counts real ready cards once and excludes private contents', () => {
  const events = [];
  let now = 1000;
  const metrics = createExperienceMetrics((e) => events.push(e), () => now);
  metrics.phase('capturing'); metrics.phase('https://private');
  now = 1500;
  metrics.cards([{ loadState: 'failed' }]);
  metrics.cards([{ loadState: 'ready', japanese: 'private word' }]);
  metrics.cards([{ loadState: 'ready' }]);
  now = 2000;
  metrics.finish([{ loadState: 'ready' }, { loadState: 'failed' }], 'partial');
  metrics.finish([], 'error'); metrics.phase('preparing');
  assert.deepEqual(events.map((e) => e.event), ['start', 'phase', 'first-ready', 'finish']);
  assert.deepEqual([events.at(-1).total, events.at(-1).ready, events.at(-1).failed], [2, 1, 1]);
  assert.equal(events.at(-1).elapsedMs, 1000);
  assert(!JSON.stringify(events).includes('private'));
  assert.doesNotThrow(() => createExperienceMetrics(() => { throw new Error('logging failed'); }).finish());
});

test('finish separates all five final card states without serializing card contents', () => {
  const events = [];
  const metrics = createExperienceMetrics((event) => events.push(event), () => 1000);
  const privateFields = { chinese: 'private word', japanese: 'private term',
    photo: 'private photo', url: 'https://private.example', token: 'private token', loadError: 'private error' };
  metrics.finish([
    { ...privateFields, loadState: 'ready', loadIssue: 'audio' },
    { ...privateFields, loadState: 'failed', loadIssue: 'word-deferred' },
    { ...privateFields, loadState: 'failed', loadIssue: 'word' },
    { ...privateFields, loadState: 'failed', loadIssue: 'deferred' },
    { ...privateFields, loadState: 'failed', loadIssue: 'audio' },
    { loadState: 'failed', loadIssue: 'audio' },
  ], 'partial');
  const { traceId, ...finish } = events.at(-1);
  assert.deepEqual(finish, { schema: 1, event: 'finish', elapsedMs: 0, outcome: 'partial',
    total: 6, ready: 1, failed: 5, wordDeferred: 1, wordFailed: 1, audioDeferred: 1, audioFailed: 2 });
  assert.equal(events.length, 2, 'Counts belong to the existing finish, without another event');
  assert.doesNotMatch(JSON.stringify(events), /private|https/);
  metrics.finish([], 'empty');
  assert.equal(events.length, 2, 'Terminal counts must not be reported twice');
});

test('unclassified unfinished cards omit the whole breakdown instead of inventing a failure stage', () => {
  for (const issue of [undefined, '', '__proto__', 'https://private.example']) {
    const events = [];
    const metrics = createExperienceMetrics((event) => events.push(event), () => 0);
    metrics.finish([{ loadState: 'ready' }, { loadState: 'pending', loadIssue: issue },
      { loadState: 'failed', loadIssue: 'word' }], 'cancelled');
    const finish = events.at(-1);
    assert.deepEqual([finish.total, finish.ready, finish.failed], [3, 1, 2]);
    for (const key of ['wordDeferred', 'wordFailed', 'audioDeferred', 'audioFailed']) {
      assert.equal(Object.hasOwn(finish, key), false);
    }
    assert.doesNotMatch(JSON.stringify(events), /private|https|__proto__/);
  }
});

test('successful and empty completions contain a complete zero breakdown', () => {
  for (const cards of [[], [{ loadState: 'ready' }, { loadState: 'ready' }]]) {
    const events = [];
    createExperienceMetrics((event) => events.push(event)).finish(cards, cards.length ? 'complete' : 'empty');
    const finish = events.at(-1);
    assert.equal(finish.failed, 0);
    assert.deepEqual(['wordDeferred', 'wordFailed', 'audioDeferred', 'audioFailed'].map((key) => finish[key]), [0, 0, 0, 0]);
  }
});

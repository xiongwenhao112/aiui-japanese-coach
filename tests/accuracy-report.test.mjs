import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildAccuracyReport, FIELD_NAMES, formatAccuracyReport, percentile } from '../tools/accuracy-report.mjs';
import { kanaRomaji } from '../modules/pronunciation.js';
import { expectedSpeechTexts, validateSpeechTranscript } from '../modules/speech-validation.js';

const transcript = (content) => ({ choices: [{ finish_reason: 'stop', message: { content } }] });
const card = (id, match, overrides = {}) => ({
  id, matchesExpectedId: match, objectCorrect: match != null,
  fields: { reviewer: 'fixture-reviewer', correct: Object.fromEntries(FIELD_NAMES.map((field) => [field, true])) },
  audio: { reviewer: 'fixture-listener', correct: true, asrPassed: true },
  ...overrides,
});
const run = (id, cards, overrides = {}) => ({
  id, status: 'completed', cacheState: 'cold', evidence: 'synthetic test fixture, not a device recording',
  recognitionReviewer: 'fixture-reviewer', cards,
  timingsMs: { captureToCardsMs: 1000, captureToAllSettledMs: 1200, tapToSoundMs: 100 },
  ...overrides,
});
const document = (runs) => ({
  schemaVersion: 1, kind: 'synthetic', appVersion: 'test',
  scenes: [{ id: 'scene-1', annotationReviewer: 'fixture-reviewer',
    expectedObjects: [{ id: 'book', label: '书' }, { id: 'cup', label: '杯子' }], runs }],
});

test('untouched public template reports pending checks, never success or zero milliseconds', async () => {
  const input = JSON.parse(await readFile(new URL('../evaluation/device-results.template.json', import.meta.url), 'utf8'));
  const report = buildAccuracyReport(input);
  assert.equal(report.evidenceStatus, 'not-device-evidence');
  assert.equal(report.overall.runs.executed, 0);
  assert.equal(report.overall.runs.pending, 2);
  assert.equal(report.overall.recognition.precision, null);
  assert.equal(report.overall.recognition.recall, null);
  assert.equal(report.overall.audio.accuracy, null);
  assert.equal(report.overall.timings.tapToSoundMs.p50, null);
  assert.match(formatAccuracyReport(report), /待测/);
});

test('object metrics penalize hallucinations, omissions and duplicate object types without inflating recall', () => {
  const report = buildAccuracyReport(document([
    run('one', [card('a', 'book'), card('b', 'book'), card('c', null)]),
  ])).overall;
  assert.deepEqual(report.recognition, {
    evaluatedRuns: 1, pendingReviewRuns: 0, expectedObjects: 2, returnedCards: 3,
    truePositives: 1, falsePositives: 2, falseNegatives: 1, duplicateCards: 1,
    precision: 1 / 3, recall: 1 / 2,
  });
  assert.equal(report.wholeCard.correct, 1);
  assert.equal(report.wholeCard.incorrect, 2);
});

test('more than twenty annotated objects are accepted without weakening per-object evidence requirements', () => {
  const expectedObjects = Array.from({ length: 25 }, (_, index) => ({ id: `object-${index}`, label: `物体${index}` }));
  const input = document([run('large-scene', expectedObjects.map(object => card(`card-${object.id}`, object.id)))]);
  input.scenes[0].expectedObjects = expectedObjects;
  const report = buildAccuracyReport(input);
  assert.equal(report.evidenceStatus, 'not-device-evidence');
  assert.equal(report.overall.recognition.expectedObjects, 25);
  assert.equal(report.overall.recognition.returnedCards, 25);
  assert.equal(report.overall.recognition.truePositives, 25);
  input.scenes[0].runs[0].cards[24].matchesExpectedId = 'unannotated';
  assert.throws(() => buildAccuracyReport(input), /annotated object ID/);
  input.scenes[0].runs[0].cards[24].matchesExpectedId = expectedObjects[24].id;
  input.scenes[0].runs[0].recognitionReviewer = null;
  assert.throws(() => buildAccuracyReport(input), /recognitionReviewer/);
});

test('unreviewed fields and ASR-only audio stay pending and expose coverage', () => {
  const result = card('a', 'book');
  result.fields.correct.reading = null;
  result.fields.correct.chinese = false;
  result.audio = { reviewer: null, correct: null, asrPassed: true };
  const report = buildAccuracyReport(document([run('one', [result])])).overall;
  assert.equal(report.fields.reading.reviewed, 0);
  assert.equal(report.fields.reading.accuracy, null);
  assert.equal(report.fields.chinese.accuracy, 0);
  assert.equal(report.audio.pending, 1);
  assert.equal(report.audio.accuracy, null);
  assert.equal(report.wholeCard.pending, 1);
  assert.equal(report.wholeCard.correct, 0);
});

test('manual recognition requires annotated photo and every output reviewed; partial review is excluded explicitly', () => {
  const input = document([run('one', [card('a', 'book'), card('b', null, { objectCorrect: null })])]);
  let report = buildAccuracyReport(input).overall;
  assert.equal(report.recognition.evaluatedRuns, 0);
  assert.equal(report.recognition.pendingReviewRuns, 1);
  assert.equal(report.recognition.precision, null);
  assert.equal(report.wholeCard.reviewed, 0);
  input.scenes[0].runs[0].cards.pop();
  input.scenes[0].annotationReviewer = null;
  report = buildAccuracyReport(input).overall;
  assert.equal(report.recognition.evaluatedRuns, 0);
  assert.equal(report.recognition.pendingReviewRuns, 1);
});

test('reviewed empty and failed runs preserve omissions and failures; missing timings are not zero', () => {
  const input = document([
    run('empty', [], { status: 'failed', timingsMs: {} }),
    run('warm', [card('a', 'book')], { cacheState: 'warm', timingsMs: { captureToCardsMs: 300, tapToSoundMs: 40 } }),
  ]);
  const report = buildAccuracyReport(input);
  assert.equal(report.overall.recognition.recall, 1 / 4);
  assert.equal(report.overall.runs.failureRate, 1 / 2);
  assert.equal(report.byCacheState.cold.recognition.recall, 0);
  assert.equal(report.byCacheState.cold.recognition.precision, null);
  assert.equal(report.byCacheState.cold.timings.tapToSoundMs.p50, null);
  assert.equal(report.byCacheState.warm.timings.tapToSoundMs.p50, 40);
  assert.equal(report.overall.timings.tapToSoundMs.samples, 1);
  assert.equal(report.overall.timings.tapToSoundMs.missing, 1);
});

test('empty scene recall is undefined while a hallucinated output still lowers precision', () => {
  const input = document([run('empty-scene', [card('a', null)])]);
  input.scenes[0].expectedObjects = [];
  const result = buildAccuracyReport(input).overall.recognition;
  assert.equal(result.precision, 0);
  assert.equal(result.recall, null);
  assert.equal(result.falsePositives, 1);
});

test('report validation rejects untraceable claims, invalid metrics and duplicate IDs', () => {
  const invalid = (edit, pattern) => {
    const input = document([run('one', [card('a', 'book')])]);
    edit(input);
    assert.throws(() => buildAccuracyReport(input), pattern);
  };
  invalid((d) => { d.scenes[0].runs[0].cards[0].matchesExpectedId = 'missing'; }, /annotated object/);
  invalid((d) => { d.scenes[0].runs[0].cards[0].audio.reviewer = null; }, /human reviewer/);
  invalid((d) => { d.scenes[0].runs[0].cards[0].fields.reviewer = null; }, /field judgement/);
  invalid((d) => { d.scenes[0].runs[0].recognitionReviewer = null; }, /recognitionReviewer/);
  invalid((d) => { d.scenes[0].runs[0].timingsMs.tapToSoundMs = -1; }, /nonnegative/);
  invalid((d) => { d.scenes[0].runs[0].timingsMs.tapToSoundMs = '100'; }, /milliseconds/);
  invalid((d) => { d.scenes[0].runs[0].evidence = null; }, /evidence/);
  invalid((d) => { d.kind = 'template'; }, /template/);
  invalid((d) => { d.scenes[0].runs.push(structuredClone(d.scenes[0].runs[0])); }, /globally unique/);
  invalid((d) => { d.scenes[0].runs[0].status = 'pending'; }, /pending runs/);
});

test('nearest rank percentiles keep tail samples visible without changing input', () => {
  const values = [600, 100, 300, 200, 400];
  assert.equal(percentile(values, 0.5), 300);
  assert.equal(percentile(values, 0.95), 600);
  assert.deepEqual(values, [600, 100, 300, 200, 400]);
  assert.equal(percentile([], 0.95), null);
});

test('CLI generates a machine-readable report without calling any network service', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'aiui-accuracy-'));
  try {
    const output = join(temporary, 'report.json');
    const text = execFileSync(process.execPath, [
      fileURLToPath(new URL('../tools/accuracy-report.mjs', import.meta.url)),
      fileURLToPath(new URL('../evaluation/device-results.template.json', import.meta.url)),
      '--json', output,
    ], { encoding: 'utf8' });
    assert.match(text, /not-device-evidence/);
    const result = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(result.overall.runs.executed, 0);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

test('representative reading matrix uses deterministic romaji and rejects added speech for every word', async () => {
  const matrix = JSON.parse(await readFile(new URL('../evaluation/reading-cases.json', import.meta.url), 'utf8'));
  assert.equal(matrix.kind, 'reference-only');
  assert(matrix.cases.length >= 10);
  for (const item of matrix.cases) {
    assert.equal(kanaRomaji(item.reading), item.romaji, item.id);
    const expected = expectedSpeechTexts(item.reading, item);
    validateSpeechTranscript(transcript(item.reading), expected);
    for (const text of [`${item.reading}です`, `${item.reading}${item.reading}`, `これは${item.japanese}です`]) {
      assert.throws(() => validateSpeechTranscript(transcript(text), expected),
        { code: 'JAPANESE_CONTENT_MISMATCH' }, item.id);
    }
  }
});

test('ASR homograph acceptance is documented as a limitation, not proof of correct sound', () => {
  const raw = { japanese: '生物', reading: 'なまもの' };
  const organism = { japanese: '生物', reading: 'せいぶつ' };
  const rawExpected = expectedSpeechTexts(raw.reading, raw);
  const organismExpected = expectedSpeechTexts(organism.reading, organism);
  validateSpeechTranscript(transcript('生物'), rawExpected);
  validateSpeechTranscript(transcript('生物'), organismExpected);
  assert.throws(() => validateSpeechTranscript(transcript('せいぶつ'), rawExpected), /不一致/);
  assert.throws(() => validateSpeechTranscript(transcript('なまもの'), organismExpected), /不一致/);
  const input = document([run('one', [card('a', 'book', {
    audio: { correct: null, reviewer: null, asrPassed: true },
  })])]);
  assert.equal(buildAccuracyReport(input).overall.audio.reviewed, 0);
});

import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const FIELD_NAMES = ['japanese', 'reading', 'romaji', 'partOfSpeech', 'chinese'];
export const TIMING_NAMES = ['captureToCardsMs', 'captureToAllSettledMs', 'tapToSoundMs'];
const present = (value) => typeof value === 'string' && value.trim().length > 0;
const optionalBool = (value) => value == null || typeof value === 'boolean';
const requireValue = (condition, message) => { if (!condition) throw new Error(message); };
const ratio = (numerator, denominator) => denominator ? numerator / denominator : null;

// Nearest-rank percentiles: deterministic for small samples; never invent zero
// latency for a missing measurement or a request that never produced sound.
export function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

function validateDocument(document) {
  requireValue(document?.schemaVersion === 1, 'schemaVersion must be 1');
  requireValue(['template', 'device-human', 'synthetic'].includes(document.kind), 'kind must be template, device-human or synthetic');
  requireValue(Array.isArray(document.scenes), 'scenes must be an array');
  const sceneIds = new Set(), runIds = new Set();
  for (const scene of document.scenes) {
    requireValue(present(scene.id) && !sceneIds.has(scene.id), 'scene IDs must be nonempty and unique');
    sceneIds.add(scene.id);
    requireValue(Array.isArray(scene.expectedObjects), `${scene.id}: expectedObjects must be an array of annotated distinct main object types`);
    requireValue(scene.annotationReviewer == null || present(scene.annotationReviewer), `${scene.id}: invalid annotationReviewer`);
    const objectIds = new Set();
    for (const object of scene.expectedObjects) {
      requireValue(present(object.id) && !objectIds.has(object.id) && present(object.label), `${scene.id}: expected objects need unique IDs and labels`);
      objectIds.add(object.id);
    }
    requireValue(Array.isArray(scene.runs), `${scene.id}: runs must be an array`);
    for (const run of scene.runs) {
      const location = `${scene.id}/${run.id}`;
      requireValue(present(run.id) && !runIds.has(run.id), `${location}: run IDs must be globally unique`);
      runIds.add(run.id);
      requireValue(['cold', 'warm', 'unknown'].includes(run.cacheState), `${location}: invalid cacheState`);
      requireValue(['pending', 'completed', 'failed'].includes(run.status), `${location}: invalid status`);
      requireValue(Array.isArray(run.cards), `${location}: cards must be an array`);
      requireValue(run.recognitionReviewer == null || present(run.recognitionReviewer), `${location}: invalid recognitionReviewer`);
      if (run.status !== 'pending') {
        requireValue(document.kind !== 'template', `${location}: template cannot contain executed runs`);
        requireValue(present(run.evidence), `${location}: executed runs require an evidence reference`);
      }
      const cardIds = new Set();
      for (const card of run.cards) {
        requireValue(present(card.id) && !cardIds.has(card.id), `${location}: card IDs must be unique`);
        cardIds.add(card.id);
        requireValue(optionalBool(card.objectCorrect), `${location}: objectCorrect must be true, false or null`);
        if (card.objectCorrect != null) requireValue(present(run.recognitionReviewer), `${location}: object judgement requires recognitionReviewer`);
        if (card.objectCorrect === true) {
          requireValue(objectIds.has(card.matchesExpectedId), `${location}: correct object must reference an annotated object ID`);
        } else {
          requireValue(card.matchesExpectedId == null, `${location}: only correct objects can reference an annotated match`);
        }
        for (const name of FIELD_NAMES) requireValue(optionalBool(card.fields?.correct?.[name]), `${location}: invalid field judgement ${name}`);
        if (FIELD_NAMES.some((name) => card.fields?.correct?.[name] != null)) {
          requireValue(present(card.fields?.reviewer), `${location}: field judgement requires a reviewer`);
        }
        requireValue(optionalBool(card.audio?.correct), `${location}: invalid audio judgement`);
        if (card.audio?.correct != null) requireValue(present(card.audio?.reviewer), `${location}: audio judgement requires a human reviewer`);
        requireValue(optionalBool(card.audio?.asrPassed), `${location}: invalid asrPassed`);
      }
      for (const name of TIMING_NAMES) {
        const value = run.timingsMs?.[name];
        requireValue(value == null || (Number.isFinite(value) && value >= 0), `${location}: ${name} must be nonnegative milliseconds or null`);
      }
      if (run.status === 'pending') {
        requireValue(!present(run.recognitionReviewer) && run.cards.length === 0 &&
          TIMING_NAMES.every((name) => run.timingsMs?.[name] == null), `${location}: pending runs cannot contain results or timings`);
      }
    }
  }
}

function reviewedMetric(values) {
  const correct = values.filter((value) => value === true).length;
  const incorrect = values.filter((value) => value === false).length;
  const reviewed = correct + incorrect;
  return { total: values.length, reviewed, correct, incorrect, pending: values.length - reviewed,
    accuracy: ratio(correct, reviewed), reviewCoverage: ratio(reviewed, values.length) };
}

function summarize(records) {
  const executed = records.filter(({ run }) => run.status !== 'pending');
  const recognitionRecords = executed.filter(({ scene, run }) => present(scene.annotationReviewer) &&
    present(run.recognitionReviewer) && run.cards.every((card) => typeof card.objectCorrect === 'boolean'));
  let truePositives = 0, returned = 0, expected = 0, duplicates = 0;
  const validMatches = new Map();
  for (const { scene, run } of recognitionRecords) {
    const matches = new Set();
    for (const card of run.cards) {
      if (card.objectCorrect && !matches.has(card.matchesExpectedId)) {
        matches.add(card.matchesExpectedId);
        validMatches.set(card, true);
      } else {
        if (card.objectCorrect) duplicates++;
        validMatches.set(card, false);
      }
    }
    truePositives += matches.size;
    expected += scene.expectedObjects.length;
    returned += run.cards.length;
  }
  const cards = executed.flatMap(({ run }) => run.cards);
  const fields = Object.fromEntries(FIELD_NAMES.map((name) =>
    [name, reviewedMetric(cards.map((card) => card.fields?.correct?.[name]))]));
  const wholeCard = reviewedMetric(cards.map((card) => {
    const values = [validMatches.get(card), ...FIELD_NAMES.map((name) => card.fields?.correct?.[name]), card.audio?.correct];
    return values.every((value) => typeof value === 'boolean') ? values.every(Boolean) : null;
  }));
  const timings = Object.fromEntries(TIMING_NAMES.map((name) => {
    const values = executed.map(({ run }) => run.timingsMs?.[name]).filter((value) => value != null);
    return [name, { samples: values.length, missing: executed.length - values.length,
      p50: percentile(values, 0.5), p95: percentile(values, 0.95) }];
  }));
  return {
    runs: { total: records.length, executed: executed.length,
      completed: executed.filter(({ run }) => run.status === 'completed').length,
      failed: executed.filter(({ run }) => run.status === 'failed').length,
      pending: records.length - executed.length,
      failureRate: ratio(executed.filter(({ run }) => run.status === 'failed').length, executed.length) },
    recognition: { evaluatedRuns: recognitionRecords.length, pendingReviewRuns: executed.length - recognitionRecords.length,
      expectedObjects: expected, returnedCards: returned, truePositives, falsePositives: returned - truePositives,
      falseNegatives: expected - truePositives, duplicateCards: duplicates,
      precision: ratio(truePositives, returned), recall: ratio(truePositives, expected) },
    fields,
    audio: reviewedMetric(cards.map((card) => card.audio?.correct)),
    wholeCard,
    timings,
  };
}

export function buildAccuracyReport(document) {
  validateDocument(document);
  const records = document.scenes.flatMap((scene) => scene.runs.map((run) => ({ scene, run })));
  return {
    schemaVersion: 1,
    sourceKind: document.kind,
    appVersion: document.appVersion || null,
    evidenceStatus: document.kind === 'device-human' ? 'supplied-manual-records-not-independently-verified' : 'not-device-evidence',
    warnings: [
      'Null means unmeasured or unreviewed, never a pass or zero latency.',
      'ASR text agreement does not certify Japanese reading, accent or audio quality.',
      'Accuracy is reported with manual review coverage; pending reviews are not passes.',
      'Recognition requires both photo annotation and complete run review; duplicates count as false positives.',
      'Latency includes measured samples only; inspect missing counts and failure rate before comparing speed.',
      'This tool aggregates supplied records; it cannot verify reviewer identity or evidence authenticity.',
    ],
    overall: summarize(records),
    byCacheState: Object.fromEntries(['cold', 'warm', 'unknown'].map((state) =>
      [state, summarize(records.filter(({ run }) => run.cacheState === state))])),
  };
}

const percent = (value) => value == null ? '待测' : `${(value * 100).toFixed(1)}%`;
export function formatAccuracyReport(report) {
  const lines = [
    `Accuracy evaluation — ${report.appVersion || 'unspecified version'} (${report.sourceKind})`,
    `Evidence: ${report.evidenceStatus}`,
  ];
  for (const [name, summary] of [['all', report.overall], ...Object.entries(report.byCacheState)]) {
    lines.push(`\n[${name}] executed ${summary.runs.executed}; pending ${summary.runs.pending}; failed ${summary.runs.failed}`,
      `Objects: precision ${percent(summary.recognition.precision)}; recall ${percent(summary.recognition.recall)}; reviewed runs ${summary.recognition.evaluatedRuns}; awaiting review ${summary.recognition.pendingReviewRuns}`);
    for (const [field, metric] of Object.entries({ ...summary.fields, audio: summary.audio, wholeCard: summary.wholeCard })) {
      lines.push(`${field}: ${percent(metric.accuracy)}; reviewed ${metric.reviewed}/${metric.total}; pending ${metric.pending}`);
    }
    for (const [metric, timing] of Object.entries(summary.timings)) {
      lines.push(`${metric}: P50 ${timing.p50 ?? '待测'}; P95 ${timing.p95 ?? '待测'}; samples ${timing.samples}; missing ${timing.missing}`);
    }
  }
  return `${lines.join('\n')}\n\n${report.warnings.join('\n')}\n`;
}

export async function runCli(args = process.argv.slice(2)) {
  requireValue(args.length === 1 || (args.length === 3 && args[1] === '--json'),
    'Usage: node tools/accuracy-report.mjs <results.json> [--json <report.json>]');
  const report = buildAccuracyReport(JSON.parse(await readFile(resolve(args[0]), 'utf8')));
  if (args[2]) await writeFile(resolve(args[2]), `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(formatAccuracyReport(report));
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch((error) => { console.error(error.message); process.exitCode = 1; });
}

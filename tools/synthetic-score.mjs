import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

export const normalizeObject = (value) => String(value || '').normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
export const cardKey = (card) => createHash('sha256').update(JSON.stringify([card.chinese || '', card.japanese || '', card.reading || card.hiragana || ''])).digest('hex').slice(0, 16);
const ratio = (a, b) => b ? a / b : null;
const percentile = (values, p) => { const sorted = values.filter(Number.isFinite).sort((a, b) => a - b); return sorted.length ? sorted[Math.ceil(sorted.length * p) - 1] : null; };
const indexLabels = (items) => {
  const index = new Map();
  for (const item of items || []) for (const name of [item.label, ...(item.aliases || [])]) {
    const key = normalizeObject(name);
    if (!key) continue;
    const labels = index.get(key) || new Set(); labels.add(item.label); index.set(key, labels);
  }
  return index;
};
const allowedReview = new Set(['primary', 'background', 'additional-visible', 'incorrect', 'unresolved']);
export function scoreSynthetic(manifest, reports, review = null, { allowPartial = false } = {}) {
  if (manifest.synthetic !== true || manifest.schema !== 1 || !Array.isArray(manifest.scenes)) throw new Error('Synthetic scene manifest required');
  const sceneMap = new Map(manifest.scenes.map((scene) => [scene.id, scene]));
  if (sceneMap.size !== manifest.scenes.length) throw new Error('Duplicate manifest scene');
  const records = reports.flatMap((report) => report.records || []);
  const manifestDigest = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  if (review?.manifestDigest && review.manifestDigest !== manifestDigest) throw new Error('Review belongs to a different manifest');
  const runIds = new Set();
  for (const run of records) {
    if (!sceneMap.has(run.sceneId) || typeof run.id !== 'string' || runIds.has(run.id) || !Array.isArray(run.cards)) throw new Error('Unknown scene, duplicate run or invalid cards');
    runIds.add(run.id);
  }
  const missingScenes = manifest.scenes.map((scene) => scene.id).filter((id) => !records.some((run) => run.sceneId === id));
  const complete = Boolean(manifest.complete && manifest.scenes.length === manifest.requestedSceneCount && !missingScenes.length);
  if (!allowPartial && !complete) throw new Error('Dataset/evaluation incomplete; use --allow-partial for an explicitly partial snapshot');
  const reviewIndex = new Map();
  for (const entry of review?.objectReviews || []) {
    const run = records.find((row) => row.id === entry.runId), card = run?.cards[entry.cardIndex];
    if (!card || !Number.isInteger(entry.cardIndex) || entry.cardKey !== cardKey(card) || !allowedReview.has(entry.action) ||
        !['model-visual-inspection', 'human-review'].includes(entry.source) || typeof entry.reviewer !== 'string' || !entry.reviewer.trim() ||
        typeof entry.reason !== 'string' || !entry.reason.trim()) throw new Error('Stale or incomplete object review');
    const key = `${entry.runId}:${entry.cardIndex}`;
    if (reviewIndex.has(key)) throw new Error('Duplicate object review');
    reviewIndex.set(key, entry);
  }
  const runs = records.map((run) => {
    const scene = sceneMap.get(run.sceneId), primary = indexLabels(scene.expectedObjects), background = indexLabels(scene.acceptableBackground);
    const seen = new Set(), seenPrediction = new Set(), matchedPrimary = new Set();
    const cards = run.cards.map((card, cardIndex) => {
      const prediction = normalizeObject(card.chinese), primaryLabels = primary.get(prediction), backgroundLabels = background.get(prediction);
      let status = 'pending', targetLabel = null, method = 'unmatched-pending-review';
      if (primaryLabels?.size === 1 && !backgroundLabels?.size) { status = 'primary'; targetLabel = [...primaryLabels][0]; method = 'predefined-exact-alias'; }
      else if (backgroundLabels?.size === 1 && !primaryLabels?.size) { status = 'background'; targetLabel = [...backgroundLabels][0]; method = 'predefined-exact-alias'; }
      const annotation = reviewIndex.get(`${run.id}:${cardIndex}`);
      if (annotation) {
        status = annotation.action === 'unresolved' ? 'pending' : annotation.action; targetLabel = annotation.targetLabel || null; method = annotation.source;
        if (status === 'primary' && !scene.expectedObjects.some((item) => item.label === targetLabel)) throw new Error('Reviewed primary target must already exist in the manifest');
        if (status === 'background' && !scene.acceptableBackground.some((item) => item.label === targetLabel)) throw new Error('Reviewed background target must already exist in the manifest');
        if (status === 'additional-visible' && (typeof targetLabel !== 'string' || !targetLabel.trim())) throw new Error('Additional visible review requires a target label');
      }
      const identity = ['primary', 'background', 'additional-visible'].includes(status) ? normalizeObject(targetLabel) : null;
      // Unknown repeated predictions are duplicates too; novel spelling remains pending.
      const duplicate = (identity && seen.has(identity)) || (prediction && seenPrediction.has(prediction));
      if (identity) seen.add(identity);
      if (prediction) seenPrediction.add(prediction);
      const originalStatus = status;
      if (duplicate) status = 'duplicate';
      if (status === 'primary') matchedPrimary.add(targetLabel);
      return { cardIndex, cardKey: cardKey(card), chinese: card.chinese || '', japanese: card.japanese || '',
        reading: card.reading || card.hiragana || '', romaji: card.romaji || '', partOfSpeech: card.partOfSpeech || '',
        dictionaryStatus: card.dictionaryStatus || 'unknown', dictionaryCandidate: card.dictionaryCandidate || '', dictionaryGloss: card.dictionaryGloss || '',
        dictionaryEdition: card.dictionaryEdition || '', loadState: card.loadState || 'unknown', loadError: card.loadError || '',
        status, ...(duplicate ? { duplicateOfStatus: originalStatus } : {}), targetLabel, method,
        ...(annotation ? { review: { source: annotation.source, reviewer: annotation.reviewer, reason: annotation.reason } } : {}) };
    });
    const counts = Object.fromEntries(['primary', 'background', 'additional-visible', 'pending', 'incorrect', 'duplicate'].map((status) =>
      [status, cards.filter((card) => card.status === status).length]));
    const accepted = counts.primary + counts.background + counts['additional-visible'];
    const total = cards.length, ready = cards.filter((card) => card.loadState === 'ready').length;
    return { id: run.id, sceneId: run.sceneId, pass: run.pass ?? null, outcome: run.outcome || 'unknown', elapsedMs: run.elapsedMs ?? null,
      clientCache: run.clientCache || 'unknown', modelRequests: (run.modelRequests || []).map((request) => ({ elapsedMs: request.elapsedMs })),
      expected: scene.expectedObjects.length, total, ready, readiness: ratio(ready, total), counts,
      primaryRecall: ratio(matchedPrimary.size, scene.expectedObjects.length), acceptedLowerBound: ratio(accepted, total),
      acceptedUpperBound: ratio(accepted + counts.pending, total), pendingReview: counts.pending,
      notMatchedPrimary: scene.expectedObjects.filter((item) => !matchedPrimary.has(item.label)).map((item) => item.label),
      cards, humanReview: 'pending-unless-separately-recorded' };
  });
  const summarize = (rows) => {
    const expected = rows.reduce((sum, row) => sum + row.expected, 0), total = rows.reduce((sum, row) => sum + row.total, 0);
    const counts = Object.fromEntries(['primary', 'background', 'additional-visible', 'pending', 'incorrect', 'duplicate'].map((key) =>
      [key, rows.reduce((sum, row) => sum + row.counts[key], 0)]));
    const accepted = counts.primary + counts.background + counts['additional-visible'];
    const ready = rows.reduce((sum, row) => sum + row.ready, 0);
    return { runs: rows.length, expected, total, ready, readiness: ratio(ready, total), counts,
      primaryRecall: ratio(counts.primary, expected), acceptedLowerBound: ratio(accepted, total), acceptedUpperBound: ratio(accepted + counts.pending, total),
      mappingCoverage: ratio(total - counts.pending, total), elapsedP50Ms: percentile(rows.map((row) => row.elapsedMs), .5),
      elapsedP95Ms: percentile(rows.map((row) => row.elapsedMs), .95) };
  };
  return { schema: 1, kind: 'synthetic-model-inspected-regression', generatedAt: new Date().toISOString(), dataset: manifest.dataset,
    complete, manifestDigest, missingScenes, requestedSceneCount: manifest.requestedSceneCount, evaluatedSceneCount: new Set(runs.map((run) => run.sceneId)).size,
    scope: 'AI-generated images and model-inspected labels; neither physical glasses nor human-ground-truth accuracy. Alias matches validate object naming only, not all Japanese fields or pronunciation.',
    rules: ['Only predefined exact normalized Chinese labels/aliases match automatically; predictions own aliases are ignored.',
      'Unknown predictions remain pending, not automatically incorrect. Duplicate types are counted separately.',
      'Accepted background does not increase primary-object recall. Unmatched primary labels may still be unresolved synonyms.',
      'Lower/upper bounds are annotation-relative naming acceptance, not certified real-world precision.',
      'Independent reviews are fingerprint-bound and do not modify predeclared expected objects.',
      'Each run contributes separately; per-pass groups avoid hiding first-run behavior with reruns.'],
    summary: summarize(runs), byPass: Object.fromEntries([...new Set(runs.map((run) => String(run.pass)))].map((pass) =>
      [pass, summarize(runs.filter((run) => String(run.pass) === pass))])), runs };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), option = (flag, fallback) => args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback;
  const reportPaths = args.flatMap((value, index) => value === '--report' ? [args[index + 1]] : []);
  if (!reportPaths.length) throw new Error('Provide one or more --report paths');
  const manifest = JSON.parse(await readFile(option('--manifest', 'evaluation/synthetic-scenes-v1/manifest.json'), 'utf8'));
  const reports = await Promise.all(reportPaths.map(async (file) => JSON.parse(await readFile(file, 'utf8'))));
  const review = option('--review') ? JSON.parse(await readFile(option('--review'), 'utf8')) : null;
  const result = scoreSynthetic(manifest, reports, review, { allowPartial: args.includes('--allow-partial') });
  const output = resolve(option('--output', 'output/synthetic-evaluation-0.8.0/score.json'));
  await mkdir(dirname(output), { recursive: true }); await writeFile(output, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ output, complete: result.complete, scenes: result.evaluatedSceneCount, summary: result.summary }));
}

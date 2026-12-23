import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { scoreSynthetic, cardKey } from '../tools/synthetic-score.mjs';
import { safeEmbeddedJson, createSyntheticReview } from '../tools/synthetic-review.mjs';
import { createReviewServer } from '../tools/serve-synthetic-review.mjs';
const manifest = () => ({ schema: 1, dataset: 'fixture', synthetic: true, complete: true, requestedSceneCount: 1,
  scenes: [{ id: 'one', file: 'one.png', expectedObjects: [{ label: '杯子', aliases: ['马克杯'] }, { label: '书', aliases: ['图书'] }],
    acceptableBackground: [{ label: '桌子', aliases: ['书桌'] }] }] });
const cards = (names) => names.map((chinese) => ({ chinese, japanese: 'テスト', reading: 'てすと', loadState: 'ready' }));
const report = (names) => ({ records: [{ id: 'one-1', sceneId: 'one', pass: 1, cards: cards(names), elapsedMs: 1500, outcome: 'complete' }] });
test('scoring preserves unknown predictions and distinguishes background, duplicates and primary recall', () => {
  const result = scoreSynthetic(manifest(), [report(['马 克 杯', '杯子', '书桌', '电脑'])]);
  assert.deepEqual(result.runs[0].cards.map((card) => card.status), ['primary', 'duplicate', 'background', 'pending']);
  assert.equal(result.summary.primaryRecall, .5);
  assert.equal(result.summary.acceptedLowerBound, .5);
  assert.equal(result.summary.acceptedUpperBound, .75);
  assert.equal(result.summary.counts.incorrect, 0);
  assert.equal(result.summary.mappingCoverage, .75);
});
test('model-provided aliases cannot self-certify an unmatched name and ambiguity stays pending', () => {
  const prediction = report(['笔记本']); prediction.records[0].cards[0].aliases = ['图书'];
  assert.equal(scoreSynthetic(manifest(), [prediction]).summary.counts.pending, 1);
  const ambiguous = manifest(); ambiguous.scenes[0].acceptableBackground[0].aliases.push('杯子');
  assert.equal(scoreSynthetic(ambiguous, [report(['杯子'])]).summary.counts.pending, 1);
});
test('reviews are independent, fingerprint-bound and cannot silently add expected primary labels', () => {
  const input = report(['笔记本']);
  const entry = { runId: 'one-1', cardIndex: 0, cardKey: cardKey(input.records[0].cards[0]), source: 'model-visual-inspection',
    reviewer: 'test reviewer', action: 'primary', targetLabel: '书', reason: 'fixture annotation reason' };
  const original = JSON.stringify(manifest());
  const result = scoreSynthetic(manifest(), [input], { objectReviews: [entry] });
  assert.equal(result.summary.counts.primary, 1);
  assert.equal(JSON.stringify(manifest()), original);
  assert.throws(() => scoreSynthetic(manifest(), [input], { objectReviews: [{ ...entry, cardKey: 'stale' }] }), /Stale/);
  assert.throws(() => scoreSynthetic(manifest(), [input], { objectReviews: [{ ...entry, targetLabel: '新增目标' }] }), /already exist/);
  assert.throws(() => scoreSynthetic(manifest(), [input], { objectReviews: [{ ...entry, reason: '' }] }), /incomplete/);
  assert.throws(() => scoreSynthetic(manifest(), [input], { manifestDigest: 'changed-manifest', objectReviews: [entry] }), /different manifest/);
});
test('partial datasets require explicit mode and reruns cannot overwrite baseline invisibly', () => {
  const partial = manifest(); partial.complete = false;
  assert.throws(() => scoreSynthetic(partial, [report(['书'])]), /incomplete/);
  assert.equal(scoreSynthetic(partial, [report(['书'])], null, { allowPartial: true }).complete, false);
  assert.throws(() => scoreSynthetic(manifest(), [report(['书']), report(['杯子'])]), /duplicate run/);
  const second = report(['书']); second.records[0].id = 'one-2'; second.records[0].pass = 2;
  const result = scoreSynthetic(manifest(), [report(['杯子']), second]);
  assert.equal(result.byPass['1'].runs, 1); assert.equal(result.byPass['2'].runs, 1);
});
test('embedded untrusted labels cannot terminate the data script', () => {
  const text = safeEmbeddedJson({ label: '</script><script>alert(1)</script>' });
  assert(!text.includes('<'));
  assert.equal(JSON.parse(text).label, '</script><script>alert(1)</script>');
});
test('review export copies only selected assets and server cannot reach secrets or escaped symlinks', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'aiui-review-')); context.after(() => rm(root, { recursive: true, force: true }));
  const dataset = join(root, 'dataset'), output = join(root, 'review'); await mkdir(dataset);
  const source = manifest();
  await writeFile(join(dataset, 'one.png'), Buffer.from([1, 2]));
  await writeFile(join(dataset, 'manifest.json'), JSON.stringify(source));
  const score = scoreSynthetic(source, [report(['书'])]); await writeFile(join(root, 'score.json'), JSON.stringify(score));
  await createSyntheticReview({ manifestPath: join(dataset, 'manifest.json'), scorePath: join(root, 'score.json'), outputDirectory: output });
  const html = await readFile(join(output, 'index.html'), 'utf8'); assert(html.includes('connect-src \'none\''));
  assert(!html.includes('__DATA__')); assert(html.includes('人工'));
  await writeFile(join(root, 'private.env'), 'DO-NOT-SERVE');
  await symlink(join(root, 'private.env'), join(output, 'assets/audio-999.wav'));
  const server = await createReviewServer(output); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  context.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(origin)).status, 200);
  assert.equal((await fetch(origin + '/assets/scene-1.png')).status, 200);
  for (const path of ['/../private.env', '/assets/audio-999.wav', '/.env', '/score.json', '/%2e%2e%2fprivate.env']) assert.equal((await fetch(origin + path)).status, 404);
  assert.equal((await fetch(origin, { method: 'POST', body: '{}' })).status, 405);
  const escape = manifest(); escape.scenes[0].file = '../private.env';
  await writeFile(join(dataset, 'manifest.json'), JSON.stringify(escape));
  await assert.rejects(createSyntheticReview({ manifestPath: join(dataset, 'manifest.json'), scorePath: join(root, 'score.json'), outputDirectory: output }), /Invalid local asset/);
});

test('review media keeps prewarm history and isolates rejected diagnostic clips from standard audio', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'aiui-review-audio-')); context.after(() => rm(root, { recursive: true, force: true }));
  const dataset = join(root, 'dataset'), first = join(root, 'first'), retry = join(root, 'retry'), diagnostic = join(root, 'diagnostic');
  for (const folder of [dataset, first, retry, diagnostic]) await mkdir(folder);
  await writeFile(join(dataset, 'one.png'), Buffer.from([1, 2]));
  await writeFile(join(dataset, 'manifest.json'), JSON.stringify(manifest()));
  await writeFile(join(root, 'score.json'), JSON.stringify(scoreSynthetic(manifest(), [report(['书'])])));
  const word = { id: 'book', japanese: '本', reading: 'ほん', candidate: '123:0:0', dictionaryEdition: 'fixture' };
  await writeFile(join(first, 'book.wav'), Buffer.from([1, 2]));
  await writeFile(join(first, 'report.json'), JSON.stringify({ records: [{ ...word, status: 200, audio: 'book.wav' }] }));
  await writeFile(join(retry, 'report.json'), JSON.stringify({ records: [{ ...word, status: 502, code: 'FAILED' }] }));
  await writeFile(join(diagnostic, 'bad.wav'), Buffer.from([3, 4]));
  await writeFile(join(diagnostic, 'report.json'), JSON.stringify({ records: [{ ...word, clips: [{ attempt: 1, file: 'bad.wav', automaticValidation: false }],
    calls: [{ kind: 'asr', attempt: 1, transcript: 'different word' }] }] }));
  const output = join(root, 'review');
  await createSyntheticReview({ manifestPath: join(dataset, 'manifest.json'), scorePath: join(root, 'score.json'), outputDirectory: output,
    audioReportPaths: [join(first, 'report.json'), join(retry, 'report.json')], diagnosticReportPaths: [join(diagnostic, 'report.json')] });
  const data = JSON.parse(await readFile(join(output, 'review-data.json'), 'utf8'));
  assert.equal(data.audio.length, 1); assert.equal(data.audio[0].status, 200); assert.equal(data.audio[0].history.length, 2);
  assert.deepEqual(data.audio[0].history.map((item) => item.status), [200, 502]);
  assert.equal(data.diagnostics.length, 1); assert.equal(data.diagnostics[0].automaticValidation, false);
  assert.match(data.diagnostics[0].path, /diagnostic-/);
  assert.notEqual(data.diagnostics[0].path, data.audio[0].path);
  assert.equal(data.audio[0].humanAudition, 'pending');
});

import { readFile, writeFile, mkdir, copyFile, realpath } from 'node:fs/promises';
import { resolve, dirname, basename, extname, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const safeEmbeddedJson = (value) => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
async function localAsset(base, name, extensions) {
  if (typeof name !== 'string' || !name || !extensions.has(extname(name).toLowerCase())) throw new Error('Invalid local asset');
  const root = await realpath(base), path = await realpath(resolve(base, name));
  if (!path.startsWith(root + sep)) throw new Error('Asset outside its report/dataset directory');
  return path;
}
export async function createSyntheticReview({ manifestPath, scorePath, audioReportPaths = [], diagnosticReportPaths = [], outputDirectory }) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')), score = JSON.parse(await readFile(scorePath, 'utf8'));
  if (manifest.dataset !== score.dataset || score.kind !== 'synthetic-model-inspected-regression') throw new Error('Mismatched review inputs');
  const output = resolve(outputDirectory), assets = resolve(output, 'assets');
  await mkdir(assets, { recursive: true });
  const scenes = [];
  for (const [index, scene] of manifest.scenes.entries()) {
    const file = await localAsset(dirname(resolve(manifestPath)), scene.file, new Set(['.png', '.jpg', '.jpeg', '.webp']));
    const relative = `assets/scene-${index + 1}${extname(file).toLowerCase()}`;
    await copyFile(file, resolve(output, relative));
    scenes.push({ id: scene.id, image: relative, conditions: scene.conditions || [], expectedObjects: scene.expectedObjects,
      acceptableBackground: scene.acceptableBackground || [], notes: scene.notes || '' });
  }
  // Later reports supersede an earlier failure for the same declared word ID,
  // but a later failure never hides a previous successful file.
  const selected = new Map(), histories = new Map();
  for (const reportPath of audioReportPaths) {
    const report = JSON.parse(await readFile(reportPath, 'utf8'));
    for (const record of report.records || []) {
      const history = histories.get(record.id) || [];
      history.push({ round: basename(dirname(resolve(reportPath))), status: record.status, code: record.code || '',
        elapsedMs: record.elapsedMs ?? null, cache: record.cache || 'unknown', audioAvailable: Boolean(record.audio && record.status === 200) });
      histories.set(record.id, history);
      const previous = selected.get(record.id);
      if (previous?.record.status === 200 && record.status !== 200) continue;
      selected.set(record.id, { record, base: dirname(resolve(reportPath)) });
    }
  }
  const audio = [];
  for (const { record, base } of selected.values()) {
    const item = { id: record.id, japanese: record.japanese, reading: record.reading, candidate: record.candidate || '',
      dictionaryEdition: record.dictionaryEdition || '', gloss: record.gloss || '', status: record.status,
      code: record.code || '', humanAudition: 'pending', path: null, history: histories.get(record.id) || [] };
    if (record.status === 200 && record.audio) {
      const file = await localAsset(base, record.audio, new Set(['.wav']));
      item.path = `assets/audio-${audio.length + 1}.wav`; await copyFile(file, resolve(output, item.path));
    }
    audio.push(item);
  }
  const diagnostics = [];
  for (const reportPath of diagnosticReportPaths) {
    const report = JSON.parse(await readFile(reportPath, 'utf8'));
    for (const record of report.records || []) for (const clip of record.clips || []) {
      const source = await localAsset(dirname(resolve(reportPath)), clip.file, new Set(['.wav']));
      const path = `assets/diagnostic-${diagnostics.length + 1}.wav`;
      await copyFile(source, resolve(output, path));
      diagnostics.push({ id: record.id, japanese: record.japanese, reading: record.reading, attempt: clip.attempt,
        automaticValidation: clip.automaticValidation === true, seconds: clip.seconds, sha256: clip.sha256, path,
        transcripts: (record.calls || []).filter((call) => call.kind === 'asr' && call.attempt === clip.attempt)
          .map((call) => String(call.transcript || call.error || 'no transcript').slice(0, 200)) });
    }
  }
  const payload = { schema: 1, scenes, score, audio, diagnostics };
  const template = await readFile(new URL('./synthetic-review-template.html', import.meta.url), 'utf8');
  await writeFile(resolve(output, 'index.html'), template.replace('__DATA__', safeEmbeddedJson(payload)));
  await writeFile(resolve(output, 'review-data.json'), JSON.stringify(payload, null, 2));
  return { output, scenes: scenes.length, runs: score.runs.length, audio: audio.filter((item) => item.path).length, audioTotal: audio.length, diagnosticClips: diagnostics.length };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), option = (flag, fallback) => args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback;
  const result = await createSyntheticReview({ manifestPath: resolve(option('--manifest', 'evaluation/synthetic-scenes-v1/manifest.json')),
    scorePath: resolve(option('--score', 'output/synthetic-evaluation-0.8.0/score.json')),
    audioReportPaths: args.flatMap((value, index) => value === '--audio-report' ? [resolve(args[index + 1])] : []),
    diagnosticReportPaths: args.flatMap((value, index) => value === '--diagnostic-report' ? [resolve(args[index + 1])] : []),
    outputDirectory: resolve(option('--output', 'output/synthetic-review-0.8.0')) });
  console.log(JSON.stringify(result));
}

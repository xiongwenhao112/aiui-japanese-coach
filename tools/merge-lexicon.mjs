// Join the JMdict lesson table with generated Chinese glosses and the audio
// pack, then report real coverage. Safe to re-run while the other two jobs are
// still producing files; it never mutates its inputs.
//
//   node tools/merge-lexicon.mjs
//
// Output: output/lexicon/lexicon.full.jsonl + coverage.json

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { loadChineseCorrections, applyChineseCorrection } from './lexicon-metadata.mjs';

const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);

const source = resolve(option('--lexicon', 'output/lexicon/lexicon.jsonl'));
const glosses = resolve(option('--glosses', 'output/lexicon/gloss-zh.jsonl'));
const contextGlosses = resolve(option('--context', 'output/lexicon/gloss-zh-context.jsonl'));
const audioDir = resolve(option('--audio', 'output/audio-pack'));
const out = resolve(option('--out', 'output/lexicon'));
const corrections = await loadChineseCorrections();

const rows = (await readFile(source, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
const zh = new Map();
if (existsSync(glosses)) {
  for (const line of (await readFile(glosses, 'utf8')).split('\n')) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (row.en && row.zh) zh.set(row.en, row.zh);
    } catch { /* torn final line while the writer is running */ }
  }
}

// Context-aware retranslations win: they were written with the headword in view.
const contextual = new Map();
if (existsSync(contextGlosses)) {
  for (const line of (await readFile(contextGlosses, 'utf8')).split('\n')) {
    if (!line) continue;
    try { const row = JSON.parse(line); if (row.key && row.zh) contextual.set(row.key, row.zh); } catch { /* torn tail */ }
  }
}

let withZh = 0;
let withZhCommon = 0;
let withAudio = 0;
let withAudioCommon = 0;
let common = 0;
let correctedChinese = 0;
for (const row of rows) {
  const value = contextual.get(`${row.key}|${row.glossEn}`) || zh.get(row.glossEn);
  if (value) { row.glossZh = value; row.chineseSource = 'model'; } else { row.glossZh = ''; row.chineseSource = ''; }
  delete row.chineseCorrectionId;
  // Exact documented corrections win over both generic and contextual model
  // translations on every rebuild. Identity drift is a build error.
  const corrected = applyChineseCorrection(row, corrections);
  if (corrected !== row) { Object.assign(row, corrected); correctedChinese++; }
  if (row.glossZh) withZh++;
  if (row.common) { common++; if (row.glossZh) withZhCommon++; }
  if (existsSync(join(audioDir, row.audio))) { row.audioReady = true; withAudio++; if (row.common) withAudioCommon++; }
  else row.audioReady = false;
}

const jsonl = join(out, 'lexicon.full.jsonl');
await mkdir(out, { recursive: true });
await writeFile(jsonl, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

const coverage = {
  generatedAt: new Date().toISOString(),
  rows: rows.length,
  common,
  chinese: { rows: withZh, contextual: contextual.size, corrections: correctedChinese, percent: Number((withZh * 100 / rows.length).toFixed(1)), common: withZhCommon,
    commonPercent: Number((withZhCommon * 100 / Math.max(common, 1)).toFixed(1)),
    source: 'model (qwen), with explicitly identified dictionary-context corrections; not blanket human review' },
  audio: { rows: withAudio, percent: Number((withAudio * 100 / rows.length).toFixed(1)), common: withAudioCommon,
    commonPercent: Number((withAudioCommon * 100 / Math.max(common, 1)).toFixed(1)) },
  fields: ['japanese', 'spellings', 'reading', 'romaji', 'pos', 'fields', 'posZh', 'glossEn', 'glossZh', 'chineseSource', 'chineseCorrectionId', 'audio', 'audioReady', 'common'],
};
await writeFile(join(out, 'coverage.json'), JSON.stringify(coverage, null, 2));
console.log(JSON.stringify({ event: 'merged', ...coverage, file: jsonl }));

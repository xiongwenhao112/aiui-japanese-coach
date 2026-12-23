// Enrich an existing Chinese/audio pack using a matching freshly built JMdict
// reference. Never modifies inputs, synthesizes audio, or calls a service.
// node tools/enrich-lexicon-metadata.mjs --input old.full.jsonl \
//   --reference rebuilt/lexicon.jsonl --out output/lexicon-enriched
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { loadChineseCorrections, enrichExistingLexiconRow } from './lexicon-metadata.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const input = resolve(option('--input', 'output/lexicon/lexicon.full.jsonl'));
const referencePath = resolve(option('--reference', 'output/lexicon/lexicon.jsonl'));
const out = resolve(option('--out', 'output/lexicon-enriched'));
const output = join(out, 'lexicon.full.jsonl');
if ([input, referencePath].includes(output)) throw new Error('Output must not overwrite input/reference');
const hash = text => createHash('sha256').update(text).digest('hex');
const inputText = await readFile(input, 'utf8');
const referenceText = await readFile(referencePath, 'utf8');
const parse = text => text.split('\n').filter(Boolean).map(line => JSON.parse(line));
const rows = parse(inputText);
const referenceRows = parse(referenceText);
const references = new Map(referenceRows.map(row => [row.key, row]));
if (references.size !== referenceRows.length || new Set(rows.map(row => row.key)).size !== rows.length || rows.length !== references.size) {
  throw new Error('Reference/input keys must be unique and cover exactly the same rows');
}
const corrections = await loadChineseCorrections();
const delta = [];
let fieldsAddedOrChanged = 0;
let spellingsAddedOrChanged = 0;
let chineseCorrected = 0;
const updated = rows.map(row => {
  const next = enrichExistingLexiconRow(row, references.get(row.key), corrections);
  const changes = {};
  for (const key of ['fields', 'spellings', 'glossZh', 'chineseSource', 'chineseCorrectionId']) {
    if (JSON.stringify(row[key]) !== JSON.stringify(next[key])) changes[key] = next[key];
  }
  if ('fields' in changes) fieldsAddedOrChanged++;
  if ('spellings' in changes) spellingsAddedOrChanged++;
  if ('glossZh' in changes || 'chineseSource' in changes || 'chineseCorrectionId' in changes) chineseCorrected++;
  if (Object.keys(changes).length) delta.push({ key: row.key, beforeSha256: hash(JSON.stringify(row)), afterSha256: hash(JSON.stringify(next)), changes });
  // All identity, pronunciation, audio location/readiness and unknown fields
  // must survive; this tool has no authority to regenerate or invalidate audio.
  for (const key of Object.keys(row).filter(key => !['fields', 'spellings', 'glossZh', 'chineseSource', 'chineseCorrectionId'].includes(key))) {
    if (JSON.stringify(row[key]) !== JSON.stringify(next[key])) throw new Error(`Unexpected change: ${row.key}/${key}`);
  }
  return next;
});
const outputText = updated.map(row => JSON.stringify(row)).join('\n') + '\n';
const report = {
  method: 'local_jmdict_metadata_enrichment', generatedAt: new Date().toISOString(),
  input: { path: input, sha256: hash(inputText), bytes: Buffer.byteLength(inputText) },
  reference: { path: referencePath, sha256: hash(referenceText), bytes: Buffer.byteLength(referenceText) },
  output: { path: output, sha256: hash(outputText), bytes: Buffer.byteLength(outputText) },
  rows: rows.length, changedRows: delta.length, fieldsAddedOrChanged, spellingsAddedOrChanged, chineseCorrected,
  maxSpellingsPerRow: updated.reduce((max, row) => Math.max(max, row.spellings?.length || 0), 0),
  maxSpellingLength: updated.reduce((max, row) => Math.max(max, ...(row.spellings || []).map(form => form.length)), 0),
  preservedIdentityAndAudioRows: rows.length, modelCalls: 0, audioRequests: 0,
  correctionIds: [...new Set(updated.map(row => row.chineseCorrectionId).filter(Boolean))],
  limitations: 'Local data build only; no service deployment or target-device verification. Existing Chinese outside the exact correction rules is unchanged, not newly reviewed.',
};
await mkdir(out, { recursive: true });
await writeFile(output, outputText);
await writeFile(join(out, 'metadata-delta.jsonl'), delta.map(item => JSON.stringify(item)).join('\n') + (delta.length ? '\n' : ''));
await writeFile(join(out, 'enrichment-report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report));

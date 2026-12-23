// Build-time metadata only. No network, model, audio or production data access.
import { readFile } from 'node:fs/promises';

export async function loadChineseCorrections(file = new URL('../lexicon-service/chinese-corrections.json', import.meta.url)) {
  const document = JSON.parse(await readFile(file, 'utf8'));
  if (document.schemaVersion !== 1 || !Array.isArray(document.corrections)) throw new Error('Invalid Chinese corrections document');
  const corrections = new Map();
  for (const correction of document.corrections) {
    if (!correction.id || !Array.isArray(correction.keys) || !correction.keys.length ||
        !Array.isArray(correction.forms) || !Array.isArray(correction.fields) ||
        correction.chineseSource !== 'dictionary-context-correction' || !correction.glossZh) {
      throw new Error('Invalid Chinese correction rule');
    }
    for (const key of correction.keys) {
      if (corrections.has(key) || !correction.forms.some(form => form.key === key)) throw new Error('Duplicate or incomplete Chinese correction identity');
      corrections.set(key, correction);
    }
  }
  return corrections;
}

export function dictionaryFields(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(field => typeof field !== 'string' || !/^[A-Za-z][A-Za-z0-9-]*$/.test(field))) {
    throw new Error('Invalid JMdict fields');
  }
  return [...new Set(value)];
}

export function dictionarySpellings(value) {
  if (!Array.isArray(value) || !value.length || value.length > 128 || value.some(form =>
    typeof form !== 'string' || !form.trim() || form.length > 160 || form !== form.normalize('NFKC') || /[\u0000-\u001f\u007f]/.test(form))) {
    throw new Error('Invalid JMdict spellings');
  }
  return [...new Set(value)].sort();
}

export function applyChineseCorrection(row, corrections) {
  const correction = corrections.get(row.key);
  if (!correction) return row;
  const form = correction.forms.find(item => item.key === row.key);
  const fields = dictionaryFields(row.fields);
  // A future edition can reorder or change a sense. Fail the build instead of
  // silently applying a stale correction merely because a key still exists.
  if (String(row.entryId) !== correction.entryId || row.sense !== correction.sense ||
      row.japanese !== form.japanese || row.reading !== form.reading || row.glossEn !== correction.glossEn ||
      fields.length !== correction.fields.length || !fields.every(field => correction.fields.includes(field))) {
    throw new Error(`Chinese correction identity/context changed: ${row.key}`);
  }
  return { ...row, glossZh: correction.glossZh, chineseSource: correction.chineseSource, chineseCorrectionId: correction.id };
}

export function enrichExistingLexiconRow(row, reference, corrections) {
  // Enrichment must not disguise a different dictionary edition or change a
  // pronunciation/cache identity. Build the reference from the matching XML.
  if (!reference || ['key', 'entryId', 'sense', 'japanese', 'reading', 'glossEn'].some(key => row[key] !== reference[key]) ||
      JSON.stringify(row.pos) !== JSON.stringify(reference.pos)) {
    throw new Error(`Lexicon reference identity changed: ${row.key}`);
  }
  const fields = dictionaryFields(reference.fields);
  const existing = dictionaryFields(row.fields);
  const spellings = dictionarySpellings(reference.spellings);
  if (!spellings.includes(row.japanese.normalize('NFKC')) || !spellings.includes(row.reading.normalize('NFKC'))) {
    throw new Error(`Lexicon reference spelling missing canonical/reading: ${row.key}`);
  }
  // Do not manufacture domain changes on old rows without a domain. Spelling
  // relations are added independently from the matching reference snapshot.
  let enriched = fields.length === existing.length && fields.every((field, i) => field === existing[i])
    ? row : { ...row, fields };
  if (JSON.stringify(row.spellings) !== JSON.stringify(spellings)) enriched = { ...enriched, spellings };
  return applyChineseCorrection(enriched, corrections);
}

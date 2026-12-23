// Export a flat, offline lesson table from the official JMdict XML.
//
// Rows are produced by the same entryCandidates() the runtime lookup uses, so
// every key here is exactly a key a card can carry: entryId:readingIndex:sense.
// That keeps the prebuilt table and the live lookup interchangeable.
//
// Fields: Japanese spelling, hiragana reading, romaji, POS (JMdict + Chinese
// label), English gloss, common flag, and the audio file for the reading.
//
// Chinese glosses are NOT in JMdict; they are joined later from
// gloss-zh.jsonl (see tools/build-chinese-glosses.mjs).

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { resolve, join } from 'node:path';

import { entryCandidates, dictionaryKey } from '../modules/dictionary.js';
import { toHiragana, alignRomaji } from '../modules/pronunciation.js';
import { partOfSpeech } from '../modules/part-of-speech.js';
import { buildSpellingIndex } from './lexicon-spellings.mjs';
import { dictionarySpellings } from './lexicon-metadata.mjs';

const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const limit = Number(option('--limit', '0'));
const out = resolve(option('--out', 'output/lexicon'));
const source = resolve(option('--source', 'dictionary-source/JMdict_e.gz'));
const sha1 = (value) => createHash('sha1').update(value).digest('hex');

// ---------------------------------------------------------------- XML

const raw = gunzipSync(readFileSync(source)).toString('utf8');
const header = raw.slice(0, 40000);
const entities = Object.fromEntries(
  [...header.matchAll(/<!ENTITY\s+(\S+)\s+"([^"]*)">/g)].map(([, name, value]) => [name, value]),
);
const entityCodes = Object.fromEntries(Object.entries(entities).map(([name, value]) => [value, name]));
const edition = /JMdict created: (\d{4}-\d{2}-\d{2})/.exec(header)?.[1] || 'unknown';

function decode(text) {
  return text.replace(/&([A-Za-z0-9.-]+);/g, (whole, name) => {
    if (name === 'amp') return '&';
    if (name === 'lt') return '<';
    if (name === 'gt') return '>';
    if (name === 'quot') return '"';
    if (name === 'apos') return "'";
    return entities[name] ?? whole;
  });
}

const inner = (block, tag) => [...block.matchAll(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'g'))]
  .map((match) => decode(match[1]).trim());
// POS, misc and field tags are entity codes; the XML text is the long English
// label, so map it back to the short code the runtime expects.
const codes = (block, tag) => inner(block, tag).map((text) => entityCodes[text] || text);

function parseEntry(block) {
  const k = [];
  for (const element of block.match(/<k_ele>[\s\S]*?<\/k_ele>/g) || []) {
    const form = /<keb>([\s\S]*?)<\/keb>/.exec(element)?.[1];
    if (!form) continue;
    k.push([decode(form).trim(), /<ke_pri>/.test(element), codes(element, 'ke_inf')]);
  }
  const r = [];
  for (const element of block.match(/<r_ele>[\s\S]*?<\/r_ele>/g) || []) {
    const reading = /<reb>([\s\S]*?)<\/reb>/.exec(element)?.[1];
    if (!reading) continue;
    r.push([decode(reading).trim(), inner(element, 're_restr'), /<re_nokanji\s*\/>/.test(element),
      /<re_pri>/.test(element), codes(element, 're_inf')]);
  }
  const s = [];
  let pos = [];
  for (const element of block.match(/<sense>[\s\S]*?<\/sense>/g) || []) {
    if (codes(element, 'pos').length) pos = codes(element, 'pos');
    const glosses = [...element.matchAll(/<gloss([^>]*)>([\s\S]*?)<\/gloss>/g)]
      .filter(([, attributes]) => !/xml:lang="(?!eng)/.test(attributes))
      .map(([, , text]) => decode(text).trim());
    s.push([inner(element, 'stagk'), inner(element, 'stagr'), pos,
      glosses, codes(element, 'misc'), codes(element, 'field')]);
  }
  return { k, r, s };
}

// ---------------------------------------------------------------- export

const entries = raw.split('<entry>').slice(1).map((chunk) => chunk.slice(0, chunk.indexOf('</entry>')));
const rows = new Map();
const stats = { entries: 0, entriesWithKanji: 0, rows: 0, commonRows: 0, readings: new Set(), noGloss: 0 };

for (const [index, chunk] of entries.entries()) {
  if (limit && index >= limit) break;
  if (/<entry_inf>/.test(chunk)) continue;
  const id = /<ent_seq>(\d+)<\/ent_seq>/.exec(chunk)?.[1];
  if (!id) continue;
  const entry = parseEntry(chunk);
  if (!entry.r.length || !entry.s.length) continue;
  const spellingIndex = buildSpellingIndex(entry, Number(id));
  stats.entries++;
  if (entry.k.length) stats.entriesWithKanji++;

  // One query per distinct hiragana reading reproduces exactly what a card
  // lookup with that reading would return.
  const queries = [...new Set(entry.r.map(([reading]) => toHiragana(reading)).filter(Boolean))];
  for (const query of queries) {
    let candidates;
    try { candidates = entryCandidates(entry, Number(id), query); } catch { continue; }
    for (const candidate of candidates) {
      if (rows.has(candidate.key)) continue;
      const reading = toHiragana(candidate.reading);
      if (!reading || !/^[\u3041-\u3096ー・ ]+$/.test(reading)) continue;
      if (!candidate.gloss) { stats.noGloss++; continue; }
      const audioKey = sha1(reading);
      rows.set(candidate.key, {
        key: candidate.key,
        entryId: candidate.entryId,
        sense: candidate.sense,
        // JMdict stores Latin acronyms in full width (ｉＰｈｏｎｅ, ＩＨ調理器);
        // NFKC gives the half-width form Japanese sites actually use. This is a
        // display form only: the key and the audio reading are unchanged.
        japanese: candidate.japanese.normalize('NFKC'),
        spellings: dictionarySpellings(spellingIndex.get(candidate.key)),
        reading,
        romaji: alignRomaji(reading, ''),
        pos: candidate.pos,
        fields: candidate.fields || [],
        posZh: partOfSpeech(candidate.pos),
        glossEn: candidate.gloss,
        common: Boolean(candidate.common),
        audio: `wav/${audioKey.slice(0, 2)}/${audioKey}.wav`,
      });
      stats.readings.add(reading);
    }
  }
  if ((index + 1) % 20000 === 0) console.log(JSON.stringify({ event: 'progress', entries: index + 1, rows: rows.size }));
}

// JMdict already carries the standard spelling per sense (kanji, katakana loanword
// or the "usually kana" form). Rewriting one entry to a single script changed
// 会う→あう / 上げる→あげる, which is wrong for learners, so the per-sense form is
// kept as published.

const list = [...rows.values()].sort((a, b) => (a.reading < b.reading ? -1 : a.reading > b.reading ? 1 : a.key < b.key ? -1 : 1));
mkdirSync(out, { recursive: true });
const jsonl = join(out, 'lexicon.jsonl');
writeFileSync(jsonl, list.map((row) => JSON.stringify(row)).join('\n') + '\n');

const summary = {
  edition,
  generatedAt: new Date().toISOString(),
  entries: stats.entries,
  entriesWithKanji: stats.entriesWithKanji,
  rows: list.length,
  commonRows: list.filter((row) => row.common).length,
  distinctReadings: stats.readings.size,
  skippedNoGloss: stats.noGloss,
  fields: ['japanese', 'spellings', 'reading', 'romaji', 'pos', 'fields', 'posZh', 'glossEn', 'common', 'audio'],
  note: 'Chinese glosses are joined from gloss-zh.jsonl; JMdict itself has no Chinese.',
};
writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ event: 'done', ...summary, file: jsonl }));

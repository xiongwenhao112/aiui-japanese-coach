// Read-only lexicon service for the prebuilt lesson table.
//
// Serves the offline JMdict export (291k entry/reading/sense rows) with the
// Chinese glosses and the audio file name for each reading. The audio bytes are
// served by nginx from /var/lib/aiui-lexicon/audio; this process never touches
// them.
//
// Binds to loopback only: os.modverify.cn terminates TLS and proxies
// /v1/lexicon here. The existing /v1/lookup and /v1/speech services are
// untouched.

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { appendFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { openSupplementService } from './supplements.mjs';

const HOST = process.env.LEXICON_HOST || '127.0.0.1';
const PORT = Number(process.env.LEXICON_PORT || 18791);
const DATA = resolve(process.env.LEXICON_DATA || '/var/lib/aiui-lexicon/lexicon.jsonl');
const AUDIO_DIR = resolve(process.env.LEXICON_AUDIO || '/var/lib/aiui-lexicon/audio');
// Native-speaker recordings (Tofugu, CC BY-SA 4.0), one clip per word, so
// homographs such as 箸/橋/端 keep their own pitch.
const NATIVE_DIR = resolve(process.env.LEXICON_NATIVE || '/data/aiui-lexicon/native');
const nativeByWord = new Map();
let nativeCount = 0;
const EDITION = process.env.LEXICON_EDITION || '2026-10-18';
// Words confirmed on a device that are not in JMdict yet. Devices are isolated,
// so this file is the only way one user's confirmation helps the next one.
const LEARNED_FILE = process.env.LEXICON_LEARNED || '/data/aiui-lexicon/learned.jsonl';
const LEARNED_MIN = Number(process.env.LEXICON_LEARNED_MIN || 2);
const learned = new Map();
const learnedByReading = new Map();
// Word content is off by default (project rule: diagnostics carry counts, never
// vocabulary). Set LEXICON_LOG_WORDS=1 only for a short debugging session.
const LOG_WORDS = process.env.LEXICON_LOG_WORDS === '1';
const scriptOf = (value) => {
  const text = String(value || '');
  if (!text) return 'empty';
  const kana = /[\u3041-\u3096\u30a1-\u30f6]/.test(text);
  const kanji = /[\u3400-\u9fff]/.test(text);
  const latin = /[A-Za-z]/.test(text);
  const kinds = [kana && 'kana', kanji && 'kanji', latin && 'latin'].filter(Boolean);
  return kinds.length > 1 ? kinds.join('+') : kinds[0] || 'symbol';
};
const MAX_ROWS = 16;

const started = Date.now();
const toHiragana = (value) => String(value || '').normalize('NFKC').replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
const byReading = new Map();
const collision = new Set();
const byWord = new Map();
const byChinese = new Map();
let rows = 0;
let audioReady = 0;
let supplements;

async function loadNative() {
  const index = resolve(NATIVE_DIR, 'index.jsonl');
  if (!existsSync(index)) return;
  const text = await readFile(index, 'utf8');
  for (const line of text.split('\n')) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row?.japanese || !row?.reading || !row?.path) continue;
    nativeByWord.set(`${row.japanese}|${row.reading}`, row.path);
  }
  nativeCount = nativeByWord.size;
  console.info(JSON.stringify({ event: 'native-loaded', rows: nativeCount }));
}

async function loadLearned() {
  if (!existsSync(LEARNED_FILE)) return;
  const text = await readFile(LEARNED_FILE, 'utf8');
  for (const line of text.split('\n')) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row?.reading || !row?.japanese || !row?.glossZh) continue;
    const key = `${row.reading}|${row.japanese}|${row.glossZh}`;
    const current = learned.get(key);
    if (current) {
      current.confirmations = Math.max(current.confirmations, Number(row.confirmations) || 1);
      current.lastSeen = row.lastSeen || current.lastSeen;
    } else {
      learned.set(key, {
        key, reading: row.reading, japanese: row.japanese, glossZh: row.glossZh,
        posZh: row.posZh || '', source: row.source || 'ai',
        confirmations: Number(row.confirmations) || 1,
        firstSeen: row.firstSeen || new Date().toISOString(),
        lastSeen: row.lastSeen || new Date().toISOString(),
      });
    }
  }
  reindexLearned();
  console.info(JSON.stringify({ event: 'learned-loaded', rows: learned.size }));
}

function reindexLearned() {
  learnedByReading.clear();
  for (const row of learned.values()) {
    const list = learnedByReading.get(row.reading) || [];
    list.push([row.japanese, row.reading, '', row.posZh, row.glossZh, '', '',
      row.confirmations >= LEARNED_MIN ? 1 : 0, ['n'], `learned:${row.key}`, row.confirmations]);
    learnedByReading.set(row.reading, list);
  }
}

// "Mug" got a slang sense from a context-free pass; learned rows carry their own
// headword, so they are only used when they agree with the looked-up reading.
function mergeLearned(list, reading) {
  const extra = learnedByReading.get(reading);
  if (!extra || !extra.length) return list;
  const seen = new Set(list.map((item) => `${item[0]}|${item[4]}`));
  return [...list, ...extra.filter((item) => !seen.has(`${item[0]}|${item[4]}`))];
}

function loadSpellings(row) {
  // Missing metadata means the legacy canonical-only contract. Explicit
  // metadata is generated against this exact entry/reading-index/sense key;
  // reject a malformed pack instead of silently trusting a truncated subset.
  if (row.spellings === undefined) return undefined;
  if (!Array.isArray(row.spellings) || !row.spellings.length || row.spellings.length > 128) {
    throw new Error('Invalid lexicon spellings');
  }
  const values = new Set([row.japanese]);
  for (const value of row.spellings) {
    if (typeof value !== 'string' || !value.trim() || value.length > 160 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new Error('Invalid lexicon spellings');
    }
    const normalized = value.normalize('NFKC').trim();
    if (!normalized || normalized.length > 160) throw new Error('Invalid lexicon spellings');
    values.add(normalized);
  }
  if (values.size > 128) throw new Error('Invalid lexicon spellings');
  return [...values];
}

async function load() {
  const text = await readFile(DATA, 'utf8');
  for (const line of text.split('\n')) {
    if (!line) continue;
    const row = JSON.parse(line);
    // Keep only what a card needs; the full row would triple memory.
    const fields = Array.isArray(row.fields) ? row.fields.filter(value => typeof value === 'string') : [];
    const spellings = loadSpellings(row);
    // Index 10 remains reserved for learned confirmation counts. Older table
    // exports have no fields; their positional identity is unchanged.
    const item = [row.japanese, row.reading, row.romaji, row.posZh, row.glossZh || '',
      row.glossEn, row.audio, row.common ? 1 : 0, row.pos, row.key, undefined, fields, spellings];
    let list = byReading.get(row.reading);
    if (!list) { list = []; byReading.set(row.reading, list); }
    list.push(item);
    for (const spelling of spellings || [row.japanese]) {
      let words = byWord.get(spelling);
      if (!words) { words = new Set(); byWord.set(spelling, words); }
      words.add(row.reading);
    }
    if (row.common && row.glossZh) {
      let zh = byChinese.get(row.glossZh);
      if (!zh) { zh = []; byChinese.set(row.glossZh, zh); }
      zh.push(item);
    }
    rows++;
    if (row.audioReady) audioReady++;
  }
  // A reading whose rows share an identical Chinese gloss can never be resolved
  // by matching alone; those always go to the user or the model.
  for (const [reading, list] of byReading) {
    if (list.length < 2) continue;
    const byGloss = new Map();
    for (const item of list) {
      const gloss = item[4];
      if (!gloss) continue;
      const set = byGloss.get(gloss) || new Set();
      set.add(item[5]);
      byGloss.set(gloss, set);
      // Same Chinese phrase coming from two different English glosses means two
      // different words collapsed by translation: never auto-pick those.
      if (set.size > 1) { collision.add(reading); break; }
    }
  }
  // Common entries first, then shortest gloss, so a caller that takes the first
  // row gets the everyday sense rather than an archaic one.
  for (const list of byReading.values()) {
    list.sort((a, b) => b[7] - a[7] || a[4].length - b[4].length);
  }
  console.info(JSON.stringify({ event: 'loaded', rows, readings: byReading.size, words: byWord.size,
    audioReady, ms: Date.now() - started }));
}

const shape = ([japanese, reading, romaji, posZh, glossZh, glossEn, audio, common, pos, key, , fields = []]) =>
  ({ key, japanese, reading, romaji, posZh, pos, fields, glossZh, glossEn,
    audio: audio.startsWith('wav/') ? audio.slice(4) : audio, common: Boolean(common) });

function send(res, status, value, cache = 'public, max-age=300') {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': cache,
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

let served = 0;
let misses = 0;
let diagMinute = 0;
let diagCount = 0;
let learnMinute = 0;
let learnCount = 0;


function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { req.destroy(); reject(new Error('too large')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (error) { reject(error); }
    });
    req.on('error', reject);
  });
}

// Only a valid JMdict entry/sense identity can establish that two spelling
// variants are the same lexical item. Equal translations alone cannot do so.
function dictionaryIdentity(item) {
  const key = item[9];
  if (typeof key !== 'string' || key.length > 64 || !/^[1-9]\d*:(?:0|[1-9]\d*):(?:0|[1-9]\d*)$/.test(key)) return null;
  const [entryId, readingIndex, sense] = key.split(':');
  if (![entryId, readingIndex, sense].every(value => Number.isSafeInteger(Number(value)))) return null;
  return `${entryId}:${sense}`;
}
const hasKanji = (value) => /[\u3400-\u9fff]/.test(value);
const spellingMatches = (item, spelling) => Boolean(spelling) &&
  (item[0] === spelling || Boolean(item[12]?.includes(spelling)));
function preference(item) {
  let score = 0;
  if (item[7]) score += 2;
  if (hasKanji(item[0])) score += 2;
  score += Math.max(0, 3 - [...item[0]].length * 0.1);
  return score;
}
function dedupe(list, preferJapanese) {
  const seen = new Map();
  for (const item of list) {
    const identity = dictionaryIdentity(item);
    // A reading-index variant may share a sense without sharing every legal
    // spelling. Only explicit intersecting spelling sets permit collapsing
    // different canonical forms. Never union those sets onto the chosen row.
    const key = identity ? JSON.stringify([identity, item[1], item[5], item[8], item[11] || []]) : Symbol();
    const groups = seen.get(key) || [];
    const canonical = toHiragana(item[0]);
    const group = groups.find(candidate => candidate.commonSpellings && item[12]
      ? candidate.commonSpellings.some(spelling => item[12].includes(spelling))
      : candidate.canonicals.size === 1 && candidate.canonicals.has(canonical));
    if (!group) {
      groups.push({ item, commonSpellings: item[12], canonicals: new Set([canonical]) });
    } else {
      group.commonSpellings = group.commonSpellings && item[12]
        ? group.commonSpellings.filter(spelling => item[12].includes(spelling)) : undefined;
      group.canonicals.add(canonical);
      // Legal query spelling outranks every display preference. A short,
      // common kanji cannot displace a long legal row that alone matches.
      const matches = spellingMatches(item, preferJapanese);
      const currentMatches = spellingMatches(group.item, preferJapanese);
      if ((matches && !currentMatches) || (matches === currentMatches && preference(item) > preference(group.item))) group.item = item;
    }
    seen.set(key, groups);
  }
  return [...seen.values()].flatMap(groups => groups.map(group => group.item));
}

const meaningTokens = (value) => String(value || '').toLowerCase().split(/[;；,，/]/).map((part) => part.trim()).filter(Boolean);
// The additional formatting-equivalent comparison retains every word inside
// parentheses, including comma-delimited qualifications or negation. Split
// alternatives only outside those parentheses so a partial explanation cannot
// become a complete matching token.
function qualifiedMeaningTokens(value) {
  const tokens = [];
  let depth = 0;
  let token = '';
  for (const char of String(value || '').toLowerCase()) {
    if (char === '(' || char === '（') depth++;
    else if (char === ')' || char === '）') depth = Math.max(0, depth - 1);
    if (!depth && /[;；,，/]/.test(char)) {
      if (token.trim()) tokens.push(token.trim());
      token = '';
    } else token += char;
  }
  if (token.trim()) tokens.push(token.trim());
  return tokens;
}
const qualifierText = (value) => String(value || '').toLowerCase().replace(/[()（）]/g, '').replace(/\s+/g, ' ').trim();
function meaningMatches(item, meaning) {
  // Preserve the existing unqualified match (apple (fruit) -> apple). This is
  // an extra exact formatting path, not general prefix/suffix or synonym logic:
  // (computer) mouse -> computer mouse, with "computer" still required here.
  if (meaningTokens(item[5]).some(token => token === meaning || token.replace(/\([^)]*\)/g, '').trim() === meaning)) return true;
  const normalized = qualifierText(meaning);
  return Boolean(normalized) && qualifiedMeaningTokens(item[5]).some(token => qualifierText(token) === normalized);
}

function scoreRow(item, query) {
  const [, , , , glossZh, , , common, , , confirmations] = item;
  // A learned word with too few confirmations may only become a choice, never a
  // silent hit, so its score is capped below the decisive threshold.
  const cap = (score) => (confirmations !== undefined && confirmations < LEARNED_MIN ? Math.min(score, 7) : score);
  let score = 0;
  if (spellingMatches(item, query.japanese)) score += 5;
  if (query.meaning) {
    // Models answer with a short gloss ("apple"), while JMdict stores qualified
    // ones ("apple (fruit)"); compare both the raw and the unqualified token.
    if (meaningMatches(item, query.meaning)) score += 3;
  }
  if (query.chinese) {
    if (glossZh === query.chinese) score += 3;
    else if (glossZh.includes(query.chinese)) score += 1;
  }
  if (common) score += 1;
  return cap(score);
}

// Deterministic resolution. A hit is only returned when the evidence is
// lopsided; anything close, gleam-colliding or unexpected becomes a question
// for the user instead of a silent guess.
function resolveOne(input) {
  const id = typeof input?.id === 'string' ? input.id.slice(0, 40) : '';
  const reading = toHiragana(input?.reading);
  const query = {
    japanese: String(input?.japanese || '').normalize('NFKC').trim().slice(0, 40),
    chinese: String(input?.chinese || '').normalize('NFKC').trim().slice(0, 40),
    meaning: String(input?.meaning || '').toLowerCase().trim().slice(0, 80),
  };
  // A missing or non-kana reading is common when the model names an object in
  // kanji only; fall back to the spelling index instead of giving up.
  let raw = reading && reading.length <= 40 ? byReading.get(reading) : undefined;
  let bySpelling = false;
  if ((!raw || !raw.length) && query.japanese) {
    const readings = byWord.get(query.japanese);
    if (readings) {
      raw = [...readings].flatMap((value) => byReading.get(value) || []);
      bySpelling = raw.length > 0;
    }
  }
  // Some models answer in Chinese only; a common-row gloss index still finds
  // the word, and ties become a user choice like any other ambiguity.
  if ((!raw || !raw.length) && query.chinese) {
    const zh = byChinese.get(query.chinese);
    if (zh) { raw = zh; bySpelling = true; }
  }
  // Dedupe only the dictionary rows: learned rows are separate words and must
  // not collapse into each other. A word absent from JMdict can still be known
  // from earlier confirmations on other devices.
  const list = mergeLearned(raw && raw.length ? dedupe(raw, query.japanese) : [], reading);
  if (!list.length) return { id, status: 'miss', reason: reading ? 'no-candidate' : 'reading',
    meta: { score: 0, margin: 0, collision: false, bySpelling, rows: 0, meaningMatch: false, readingMatch: false } };
  const scored = list.map((item) => ({ item, score: scoreRow(item, query) }))
    // Keep choice ordering deterministic. A shorter gloss does not establish
    // a more general sense and never breaks the margin required for a hit.
    .sort((a, b) => b.score - a.score || a.item[5].length - b.item[5].length || b.item[7] - a.item[7]);
  const top = scored[0];
  const second = scored[1];
  const margin = second ? top.score - second.score : top.score;
  // Spelling/Chinese fallback may discover candidates, but cannot override a
  // missing/conflicting reading or bypass that actual reading's collision.
  // A unique row is still only a candidate: it must satisfy the same evidence
  // threshold, and a supplied conflicting English meaning prevents auto-hit.
  const hasCollision = list.some(item => collision.has(item[1]));
  const readingMatch = reading === top.item[1];
  const meaningMatch = Boolean(query.meaning) && meaningMatches(top.item, query.meaning);
  const decisive = dictionaryIdentity(top.item) && readingMatch
    && (!query.meaning || meaningMatch)
    && !hasCollision && top.score >= 8 && margin >= 3;
  const meta = { score: top.score, margin, collision: hasCollision, bySpelling, rows: list.length, meaningMatch, readingMatch };
  if (decisive) return { id, status: 'hit', row: shape(top.item), reason: 'matched', meta };
  const candidates = scored.filter((entry) => entry.score > 0 || entry.item[7]).slice(0, 3).map((entry) => shape(entry.item));
  if (!candidates.length) return { id, status: 'miss', reason: 'no-match', meta };
  // Equal Chinese translations may conceal different meanings (for example
  // a building elevator and an aircraft elevator). They never authorize a hit.
  return { id, status: 'ambiguous', candidates, meta };
}

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/v1/supplements' || url.pathname.startsWith('/v1/supplements/')) {
    if (!supplements) return send(res, 503, { apiVersion: 1, contentVersion: 1, status: 'error', reason: 'supplements-disabled' }, 'no-store');
    void supplements.handle(req, res);
    return;
  }
  if (url.pathname === '/v1/learn' && req.method === 'POST') {
    readJson(req, 8 * 1024).then(async (body) => {
      const minute = Math.floor(Date.now() / 60000);
      if (learnMinute !== minute) { learnMinute = minute; learnCount = 0; }
      if (++learnCount > 120) return send(res, 429, { error: 'busy' }, 'no-store');
      const items = Array.isArray(body?.items) ? body.items : [];
      if (items.length > 10) return send(res, 400, { error: 'too many items' }, 'no-store');
      const accepted = [];
      for (const item of items) {
        const reading = toHiragana(item?.reading);
        const japanese = String(item?.japanese || '').normalize('NFKC').trim().slice(0, 40);
        const glossZh = String(item?.glossZh || '').normalize('NFKC').trim().slice(0, 40);
        const posZh = String(item?.posZh || '').normalize('NFKC').trim().slice(0, 20);
        const source = item?.source === 'choice' ? 'choice' : 'ai';
        if (!reading || reading.length > 40 || !japanese || !glossZh || !/[\u3400-\u9fff]/.test(glossZh)) continue;
        const key = `${reading}|${japanese}|${glossZh}`;
        const now = new Date().toISOString();
        const current = learned.get(key);
        const row = current
          ? { ...current, confirmations: current.confirmations + 1, lastSeen: now }
          : { key, reading, japanese, glossZh, posZh, source, confirmations: 1, firstSeen: now, lastSeen: now };
        learned.set(key, row);
        accepted.push({ key, confirmations: row.confirmations });
        await appendFile(LEARNED_FILE, JSON.stringify({ ...row, event: 'learn' }) + '\n').catch(() => {});
      }
      reindexLearned();
      console.info(JSON.stringify({ event: 'learn', items: items.length, accepted: accepted.length,
        ready: accepted.filter((row) => row.confirmations >= LEARNED_MIN).length }));
      send(res, 202, { ok: true, accepted, min: LEARNED_MIN }, 'no-store');
    }).catch(() => send(res, 400, { error: 'invalid request' }, 'no-store'));
    return;
  }
  if (url.pathname === '/v1/diagnostics' && req.method === 'POST') {
    readJson(req, 16 * 1024).then((body) => {
      const minute = Math.floor(Date.now() / 60000);
      if (diagMinute !== minute) { diagMinute = minute; diagCount = 0; }
      if (++diagCount > 120) return send(res, 429, { error: 'busy' }, 'no-store');
      const traceId = /^[a-z0-9-]{1,64}$/i.test(String(body?.traceId || '')) ? body.traceId : '';
      const stage = ['vision', 'resolve', 'prepare', 'cards', 'error'].includes(body?.stage) ? body.stage : 'unknown';
      const bytes = JSON.stringify(body?.data ?? null).length;
      console.info(JSON.stringify({ event: 'diagnostic', traceId, stage,
        appVersion: String(body?.appVersion || '').slice(0, 16), bytes,
        ...(LOG_WORDS ? { data: body?.data ?? null } : {}) }));
      send(res, 202, { ok: true }, 'no-store');
    }).catch((error) => {
      console.error(JSON.stringify({ event: 'diagnostic-error', message: String(error?.message || error).slice(0, 120) }));
      send(res, 400, { error: 'invalid request' }, 'no-store');
    });
    return;
  }
  if (url.pathname === '/v1/resolve' && req.method === 'POST') {
    readJson(req, 8 * 1024).then((body) => {
      const items = Array.isArray(body?.items) ? body.items : [];
      if (!items.length) return send(res, 400, { error: 'items required' }, 'no-store');
      // A request bound protects the service; clients may send further batches.
      // Never acknowledge a silently truncated set of objects as a complete reply.
      if (items.length > 12) return send(res, 400, { error: 'too many items' }, 'no-store');
      const startedAt = Date.now();
      const results = items.map((item) => resolveOne(item));
      // Diagnostics only: counts and miss reasons, never words or readings.
      const summary = { hit: 0, ambiguous: 0, miss: 0 };
      const reasons = {};
      for (const result of results) {
        summary[result.status] = (summary[result.status] || 0) + 1;
        if (result.status === 'miss' && result.reason) reasons[result.reason] = (reasons[result.reason] || 0) + 1;
      }
      const details = results.map((result, index) => {
        const item = items[index] || {};
        const detail = {
          i: index,
          st: result.status,
          why: result.reason || '',
          has: `${item.reading ? 'r' : '-'}${item.japanese ? 'j' : '-'}${item.chinese ? 'c' : '-'}${item.meaning ? 'm' : '-'}`,
          rt: scriptOf(toHiragana(item.reading)),
          jt: scriptOf(item.japanese),
          rl: [...String(item.reading || '')].length,
          ...(result.meta || {}),
        };
        if (LOG_WORDS) {
          detail.r = String(item.reading || '').slice(0, 40);
          detail.j = String(item.japanese || '').slice(0, 40);
          detail.c = String(item.chinese || '').slice(0, 40);
          detail.m = String(item.meaning || '').slice(0, 40);
        }
        return detail;
      });
      console.info(JSON.stringify({ event: 'resolve', items: items.length, ...summary, reasons,
        ms: Date.now() - startedAt, ua: String(req.headers['user-agent'] || '').slice(0, 24), details }));
      for (const result of results) delete result.meta;
      send(res, 200, { apiVersion: 1, edition: EDITION, results }, 'no-store');
    }).catch((error) => {
      console.error(JSON.stringify({ event: 'resolve-error', message: String(error?.message || error).slice(0, 120) }));
      send(res, 400, { error: 'invalid request' }, 'no-store');
    });
    return;
  }
  if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' }, 'no-store');
  if (url.pathname === '/health') return send(res, 200, { ok: true, rows, readings: byReading.size }, 'no-store');
  if (url.pathname === '/v1/lexicon/info') {
    return send(res, 200, { service: 'aiui-lexicon', apiVersion: 1, rows, readings: byReading.size,
      words: byWord.size, audioReady, audioDir: AUDIO_DIR, loadedInMs: Date.now() - started }, 'public, max-age=60');
  }
  if (url.pathname === '/v1/lexicon') {
    const reading = (url.searchParams.get('reading') || '').trim().normalize('NFKC');
    const word = (url.searchParams.get('japanese') || '').trim().normalize('NFKC');
    if (!reading && !word) return send(res, 400, { error: 'reading or japanese required' }, 'no-store');
    const key = reading || '';
    let list = key ? byReading.get(key) : undefined;
    if (!list && word) {
      const readings = byWord.get(word);
      if (readings) list = [...readings].flatMap((value) => byReading.get(value) || []);
    }
    if (!list || !list.length) {
      misses++;
      return send(res, 404, { reading: key, rows: [] }, 'public, max-age=60');
    }
    served++;
    const limit = Math.min(MAX_ROWS, Math.max(1, Number(url.searchParams.get('limit')) || MAX_ROWS));
    return send(res, 200, { reading: key || word, rows: list.slice(0, limit).map(shape) }, 'public, max-age=86400');
  }
  // Reading-keyed audio: the client sends the kana it already has, the service
  // resolves the content-addressed file. No hashing on the glasses.
  if (url.pathname === '/v1/audio') {
    const reading = (url.searchParams.get('reading') || '').trim().normalize('NFKC');
    const word = (url.searchParams.get('word') || '').trim().normalize('NFKC');
    if (!reading || reading.length > 40) return send(res, 400, { error: 'bad reading' }, 'no-store');
    // A word-specific recording wins: it carries the correct pitch for this
    // spelling, which a reading-keyed clip cannot.
    if (word && word.length <= 40) {
      const native = nativeByWord.get(`${word}|${reading}`);
      if (native) {
        const nativeFile = resolve(NATIVE_DIR, native);
        if (existsSync(nativeFile)) {
          const stat = statSync(nativeFile);
          res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': stat.size,
            'Cache-Control': 'public, max-age=31536000, immutable' });
          createReadStream(nativeFile).pipe(res);
          served++;
          return;
        }
      }
    }
    const name = createHash('sha1').update(reading).digest('hex');
    const file = resolve(AUDIO_DIR, name.slice(0, 2), `${name}.wav`);
    if (!existsSync(file)) {
      misses++;
      console.info(JSON.stringify({ event: 'audio-miss', served, misses }));
      return send(res, 404, { error: 'no audio' }, 'public, max-age=300');
    }
    const stat = statSync(file);
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': stat.size,
      'Cache-Control': 'public, max-age=31536000, immutable' });
    createReadStream(file).pipe(res);
    served++;
    return;
  }
  if (url.pathname === '/internal/metrics') return send(res, 200, { served, misses, rows, uptimeMs: Date.now() - started }, 'no-store');
  // Audio is normally served by nginx; this branch keeps the service testable
  // when run locally without a proxy.
  if (url.pathname.startsWith('/audio/')) {
    const name = url.pathname.slice(7);
    if (!/^[a-f0-9]{2}\/[a-f0-9]{40}\.wav$/.test(name)) return send(res, 400, { error: 'bad name' }, 'no-store');
    const file = resolve(AUDIO_DIR, name);
    if (!existsSync(file)) { misses++; return send(res, 404, { error: 'not found' }, 'no-store'); }
    const stat = statSync(file);
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': stat.size,
      'Cache-Control': 'public, max-age=31536000, immutable' });
    createReadStream(file).pipe(res);
    return;
  }
  send(res, 404, { error: 'not found' }, 'no-store');
});

await load();
await loadLearned();
await loadNative();
if (process.env.SUPPLEMENT_DIR) {
  supplements = await openSupplementService({
    directory: process.env.SUPPLEMENT_DIR,
    speechUrl: process.env.SUPPLEMENT_SPEECH_URL || 'http://127.0.0.1:18790/v1/speech',
    speechToken: process.env.SUPPLEMENT_SPEECH_TOKEN || '',
    trustLocalProxy: process.env.TRUST_LOCAL_PROXY === '1',
    ...(process.env.SUPPLEMENT_MAX_ENTRIES ? { maxEntries: Number(process.env.SUPPLEMENT_MAX_ENTRIES) } : {}),
    ...(process.env.SUPPLEMENT_MAX_BYTES ? { maxBytes: Number(process.env.SUPPLEMENT_MAX_BYTES) } : {}),
  }, {
    formalConflict(item) {
      // Exact legal spellings, including restricted JMdict aliases, govern
      // name/reading conflicts. An unrelated homophone alone blocks nothing.
      if ([item.japanese, ...item.lookupNames].some(name => byWord.has(name))) return true;
      // Same reading AND same explicit meaning may already name a dictionary
      // object under another spelling; ask for text resolution, not AI promotion.
      return (byReading.get(item.reading) || []).some(row => meaningMatches(row, item.meaning));
    },
    async staticAudio(item, signal) {
      const native = nativeByWord.get(`${item.japanese}|${item.reading}`);
      const hash = createHash('sha1').update(item.reading).digest('hex');
      const candidates = [
        ...(native ? [{ path: resolve(NATIVE_DIR, native), source: 'native' }] : []),
        { path: resolve(AUDIO_DIR, hash.slice(0, 2), `${hash}.wav`), source: 'prebuilt' },
      ];
      for (const candidate of candidates) {
        if (signal.aborted) throw Error('cancelled');
        if (!existsSync(candidate.path)) continue;
        const size = statSync(candidate.path).size;
        if (size < 44 || size > 2 * 1024 * 1024) continue;
        return { bytes: await readFile(candidate.path), source: candidate.source };
      }
      return null;
    },
  });
}
server.on('close', () => supplements?.close());
server.listen(PORT, HOST, () => {
  console.info(JSON.stringify({ event: 'listening', host: HOST, port: PORT, data: DATA }));
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { supplements?.close(); server.close(() => process.exit(0)); });
}

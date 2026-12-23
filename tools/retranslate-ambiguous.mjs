// Context-aware retranslation for ambiguous one-word English glosses.
//
// The bulk pass translated each unique English gloss on its own, so a word like
// "mug" could become 俚语「脸」 even for マグカップ. This pass sends the Japanese
// headword, its reading, part of speech and the other senses of the same word,
// so the translator can pick the right meaning.
//
// Output: output/lexicon/gloss-zh-context.jsonl  {key, japanese, en, zh, m, t}
// Resumable; never mutates the lexicon.

import { readFile, appendFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadEnvFile } from 'node:process';

const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);

const pack = resolve(option('--pack', 'output/lexicon/lexicon.full.jsonl'));
const out = resolve(option('--out', 'output/lexicon'));
const model = option('--model', 'qwen-plus');
const batchSize = Number(option('--batch', '12'));
const concurrency = Number(option('--concurrency', '4'));
const limit = Number(option('--limit', '0'));
// Only retranslate rows whose English gloss is one of these exact words. Broad
// heuristics caught correct answers (iPad（苹果平板电脑）) as well as wrong ones.
const only = new Set(String(option('--only', '')).split(',').map((word) => word.trim().toLowerCase()).filter(Boolean));

try { loadEnvFile(resolve(root, 'speech-service/.env')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const apiKey = (process.env.DASHSCOPE_API_KEY || '').trim();
if (!apiKey) throw new Error('缺少 DASHSCOPE_API_KEY');

const rows = (await readFile(pack, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
const common = rows.filter((row) => row.common);
// Same word (same reading) shares its other senses as disambiguation context.
const sensesByReading = new Map();
for (const row of common) {
  const list = sensesByReading.get(row.reading) || [];
  list.push(row.glossEn);
  sensesByReading.set(row.reading, list);
}
const pool = only.size ? rows : common;
const ambiguous = pool.filter((row) => only.size
  ? only.has(row.glossEn.toLowerCase().trim())
  : (!/[;；]/.test(row.glossEn) && row.glossEn.length <= 14));
const key = (row) => `${row.key}|${row.glossEn}`;
const file = join(out, 'gloss-zh-context.jsonl');
await mkdir(out, { recursive: true });
const done = new Map();
if (existsSync(file)) {
  for (const line of (await readFile(file, 'utf8')).split('\n')) {
    if (!line) continue;
    try { const row = JSON.parse(line); if (row.key && row.zh) done.set(row.key, row.zh); } catch { /* torn tail */ }
  }
}
const pending = ambiguous.filter((row) => !done.has(key(row)));
const selected = limit > 0 ? pending.slice(0, limit) : pending;
console.log(JSON.stringify({ event: 'plan', ambiguous: ambiguous.length, done: done.size, pending: selected.length, model }));

const SYSTEM = [
  '你是日语学习词典的编者。给你日语词头、读音、词性和它的英文释义，写对应的简体中文释义。',
  '规则：',
  '1. 以日语词头为准选择词义。英文单词可能多义（mug 既可指马克杯，也可指脸），必须选出与日语词头相符的那一个。',
  '2. 只翻译义项，不解释、不加例句、不写日语、不加拼音。',
  '3. 多个义项用中文分号「；」分隔，顺序与英文一致。',
  '4. 英文里的括号限定语照常翻译保留。',
  '5. 使用初学者能懂的简体中文名词或短语，不要文言。',
  '6. 只输出 JSON 对象，键是输入的 id，值是中文释义。',
].join('\n');

function valid(value) {
  // Chinese only: a mixed answer like "爱； affection" means the model leaked
  // the source language instead of translating it.
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 80 &&
    /[\u3400-\u9fff]/.test(value) && !/[\r\n]/.test(value) && !/[A-Za-z]{2,}/.test(value);
}

async function translate(batch) {
  const payload = batch.map((row, index) => ({
    id: String(index),
    japanese: row.japanese,
    reading: row.reading,
    pos: row.posZh,
    en: row.glossEn,
    others: [...new Set(sensesByReading.get(row.reading) || [])].filter((gloss) => gloss !== row.glossEn).slice(0, 4),
  }));
  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, temperature: 0, response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: JSON.stringify(payload) }] }),
    signal: AbortSignal.timeout(60000),
  });
  if (response.status === 429) { await sleep(4000); throw new Error('429'); }
  if (!response.ok) { await response.body?.cancel(); throw new Error('HTTP ' + response.status); }
  const body = await response.json();
  let parsed;
  try { parsed = JSON.parse(body?.choices?.[0]?.message?.content || ''); } catch { throw new Error('JSON'); }
  return batch.map((row, index) => [row, parsed[String(index)]]);
}

let cursor = 0;
let written = 0;
let failed = 0;
async function worker() {
  while (cursor < selected.length) {
    const start = cursor;
    cursor += batchSize;
    const batch = selected.slice(start, start + batchSize);
    if (!batch.length) return;
    let pairs;
    try { pairs = await translate(batch); }
    catch {
      pairs = [];
      for (const row of batch) { try { pairs.push(...(await translate([row]))); } catch { pairs.push([row, undefined]); } }
    }
    const lines = [];
    for (const [row, value] of pairs) {
      if (valid(value)) { lines.push(JSON.stringify({ key: key(row), japanese: row.japanese, en: row.glossEn, zh: value.trim(), m: model, t: new Date().toISOString() })); written++; }
      else failed++;
    }
    if (lines.length) await appendFile(file, lines.join('\n') + '\n');
    if (written && written % 200 < batchSize) console.log(JSON.stringify({ event: 'progress', written, failed, remaining: selected.length - cursor }));
  }
}
await Promise.all(Array.from({ length: Math.min(concurrency, Math.ceil(selected.length / batchSize)) }, worker));
await writeFile(join(out, 'gloss-zh-context.summary.json'), JSON.stringify({ model, ambiguous: ambiguous.length, written, failed, finishedAt: new Date().toISOString() }, null, 2));
console.log(JSON.stringify({ event: 'done', written, failed, out: file }));

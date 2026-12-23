// Bulk Chinese glosses for the offline lesson table.
//
// JMdict is Japanese–English only, so Chinese is generated here and labelled
// as model output. Common entries are translated first; a later run can finish
// the long tail without redoing anything.
//
// Output is one JSONL row per unique English gloss:
//   {"en":"book; volume","zh":"书；卷","m":"qwen-plus","t":"..."}
//
// Resumable: existing rows are loaded and skipped.

import { readFile, appendFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadEnvFile } from 'node:process';

const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const flag = (name) => args.includes(name);

const pack = resolve(option('--pack', 'output/lexicon/lexicon.jsonl'));
const out = resolve(option('--out', 'output/lexicon'));
const model = option('--model', 'qwen-plus');
const batchSize = Number(option('--batch', '20'));
const concurrency = Number(option('--concurrency', '6'));
const limit = Number(option('--limit', '0'));
const scope = option('--scope', 'all');
const retryOnly = flag('--retry');

if (!['common', 'all'].includes(scope)) throw new Error('--scope must be common or all');
if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 40) throw new Error('--batch must be 1..40');

try { loadEnvFile(resolve(root, 'speech-service/.env')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const apiKey = (process.env.DASHSCOPE_API_KEY || '').trim();
if (!apiKey) throw new Error('缺少 DASHSCOPE_API_KEY');

const file = join(out, 'gloss-zh.jsonl');
await mkdir(out, { recursive: true });

const rows = (await readFile(pack, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
// Common first: a partial run still covers everyday vocabulary. A gloss may
// appear in both groups, so the union is deduplicated once.
const ordered = [...new Set([
  ...rows.filter((row) => row.common).map((row) => row.glossEn),
  ...(scope === 'all' ? rows.filter((row) => !row.common).map((row) => row.glossEn) : []),
])];

const done = new Map();
if (existsSync(file)) {
  for (const line of (await readFile(file, 'utf8')).split('\n')) {
    if (!line) continue;
    try { const row = JSON.parse(line); if (row.en && row.zh) done.set(row.en, row.zh); } catch { /* torn tail */ }
  }
}
const pending = ordered.filter((gloss) => !done.has(gloss) || (retryOnly && !done.get(gloss)));
const selected = limit > 0 ? pending.slice(0, limit) : pending;
console.log(JSON.stringify({ event: 'plan', model, scope, unique: ordered.length, done: done.size, pending: selected.length, out }));

const SYSTEM = [
  '你是日语学习词典的编者，把 JMdict 的英文释义翻译成简洁、准确的简体中文释义。',
  '规则：',
  '1. 只翻译义项本身，不解释、不加例句、不写日语、不加拼音。',
  '2. 多个义项用中文分号「；」分隔，顺序和数量与英文一致。',
  '3. 括号里的限定语保留并翻译，例如 (computer) 译为（电脑）。',
  '4. 使用初学者能懂的简体中文名词或短语，避免文言和口语。',
  '5. 生物、专有名词使用通用译名。',
  '6. 只输出 JSON 对象，键是输入的 id，值是中文释义；不要输出任何其他字符。',
].join('\n');

const CJK = /[\u3400-\u9fff]/;
function valid(text) {
  if (typeof text !== 'string') return false;
  const value = text.trim();
  return value.length > 0 && value.length <= 80 && CJK.test(value) && !/[\r\n]/.test(value);
}

async function translate(batch) {
  const payload = Object.fromEntries(batch.map((gloss, index) => [String(index), gloss]));
  const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: JSON.stringify(payload) },
      ],
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (response.status === 429) {
    const retryAfter = Number(response.headers.get('retry-after')) * 1000;
    await response.body?.cancel();
    await sleep(Number.isFinite(retryAfter) ? retryAfter : 5000);
    throw new Error('429');
  }
  if (!response.ok) { await response.body?.cancel(); throw new Error('HTTP ' + response.status); }
  const body = await response.json();
  const content = body?.choices?.[0]?.message?.content || '';
  let parsed;
  try { parsed = JSON.parse(content); } catch { throw new Error('JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('SHAPE');
  return batch.map((gloss, index) => [gloss, parsed[String(index)]]);
}

let written = 0;
let failed = 0;
let cursor = 0;
const started = Date.now();

async function worker() {
  while (cursor < selected.length) {
    const start = cursor;
    cursor += batchSize;
    const batch = selected.slice(start, start + batchSize);
    if (!batch.length) return;
    let pairs;
    try { pairs = await translate(batch); } catch {
      // A failed batch is retried item by item so one bad gloss cannot sink 20.
      pairs = [];
      for (const gloss of batch) {
        try { pairs.push(...(await translate([gloss]))); } catch { pairs.push([gloss, undefined]); }
      }
    }
    const lines = [];
    for (const [gloss, value] of pairs) {
      if (valid(value)) { lines.push(JSON.stringify({ en: gloss, zh: value.trim(), m: model, t: new Date().toISOString() })); written++; }
      else { failed++; lines.push(JSON.stringify({ en: gloss, zh: '', m: model, t: new Date().toISOString() })); }
    }
    if (lines.length) await appendFile(file, lines.join('\n') + '\n');
    const elapsed = (Date.now() - started) / 60000;
    const rate = written / Math.max(elapsed, 0.01);
    if (written && written % 200 < batchSize) {
      console.log(JSON.stringify({ event: 'progress', written, failed, remaining: selected.length - cursor,
        ratePerMin: Math.round(rate), etaMin: Math.round((selected.length - cursor) / Math.max(rate, 1)) }));
    }
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, Math.ceil(selected.length / batchSize)) }, worker));
await writeFile(join(out, 'gloss-zh.summary.json'), JSON.stringify({
  model, scope, unique: ordered.length, doneBefore: done.size, written, failed,
  finishedAt: new Date().toISOString(),
  note: 'Model-generated Chinese glosses. Not human-reviewed, not a dictionary source.',
}, null, 2));
console.log(JSON.stringify({ event: 'done', written, failed, doneTotal: done.size + written, out: file }));

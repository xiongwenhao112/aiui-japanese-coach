// Builds the native-speaker audio pack from Tofugu's open recordings.
//
// The WaniKani audio is recorded per word and named 単語【よみ】.mp3, so 箸/橋/端
// each get their own clip with the correct pitch. Clips are converted to mono
// 16 kHz PCM WAV (the only format the glasses client accepts) and addressed by
// sha1(word|reading).
//
// Output: output/native-audio/native/<xx>/<sha1>.wav + index.jsonl
// Resumable: existing files are skipped.

import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);

const treeFile = option('--tree', '/tmp/wk-tree.json');
const lexicon = resolve(option('--lexicon', 'output/lexicon/lexicon.full.jsonl'));
const out = resolve(option('--out', 'output/native-audio'));
const concurrency = Number(option('--concurrency', '6'));
const limit = Number(option('--limit', '0'));
// A full repository checkout is far faster than 6k individual downloads.
const localDir = option('--local', '');
const BASE = 'https://raw.githubusercontent.com/tofugu/japanese-vocabulary-pronunciation-audio/master/lib/mp3/';

const rows = (await readFile(lexicon, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
const wanted = new Map();
for (const row of rows) {
  if (!row.japanese || !row.reading) continue;
  const name = `${row.japanese}【${row.reading}】`;
  if (!wanted.has(name)) wanted.set(name, { japanese: row.japanese, reading: row.reading, common: Boolean(row.common) });
}

const tree = JSON.parse(await readFile(treeFile, 'utf8'));
const files = tree.tree.map((entry) => entry.path)
  .filter((path) => path.startsWith('lib/mp3/') && path.endsWith('.mp3'))
  .map((path) => path.slice(8, -4));
const selected = files.filter((name) => wanted.has(name)).map((name) => ({ name, ...wanted.get(name) }));
const chosen = limit > 0 ? selected.slice(0, limit) : selected;
console.log(JSON.stringify({ event: 'plan', recordings: files.length, matched: selected.length, pending: chosen.length }));

await mkdir(join(out, 'native'), { recursive: true });
const indexPath = join(out, 'native', 'index.jsonl');
const done = new Set();
if (existsSync(indexPath)) {
  for (const line of (await readFile(indexPath, 'utf8')).split('\n')) {
    if (!line) continue;
    try { done.add(JSON.parse(line).japanese + '|' + JSON.parse(line).reading); } catch { /* torn tail */ }
  }
}

const tmp = join(out, 'tmp');
await mkdir(tmp, { recursive: true });
let ok = 0;
let failed = 0;
const pending = chosen.filter((item) => !done.has(`${item.japanese}|${item.reading}`));
let cursor = 0;

async function worker() {
  while (cursor < pending.length) {
    const item = pending[cursor++];
    const hash = createHash('sha1').update(`${item.japanese}|${item.reading}`).digest('hex');
    const target = join(out, 'native', hash.slice(0, 2), `${hash}.wav`);
    if (existsSync(target)) { ok++; continue; }
    const mp3 = join(tmp, `${hash}.mp3`);
    const wav = join(tmp, `${hash}.wav`);
    try {
      if (localDir) {
        await writeFile(mp3, await readFile(join(localDir, item.name + '.mp3')));
      } else {
        const response = await fetch(BASE + encodeURIComponent(item.name) + '.mp3', { signal: AbortSignal.timeout(20000) });
        if (!response.ok) { failed++; continue; }
        await writeFile(mp3, Buffer.from(await response.arrayBuffer()));
      }
      await run('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', mp3, wav]);
      const buffer = await readFile(wav);
      if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF') { failed++; continue; }
      const dataBytes = buffer.length - 44;
      const ms = Math.round((dataBytes / 32000) * 1000);
      if (ms < 150 || ms > 4000) { failed++; continue; }
      await mkdir(join(out, 'native', hash.slice(0, 2)), { recursive: true });
      await writeFile(target, buffer);
      const record = { japanese: item.japanese, reading: item.reading, common: item.common,
        path: `${hash.slice(0, 2)}/${hash}.wav`, bytes: buffer.length, ms };
      await writeFile(indexPath, JSON.stringify(record) + '\n', { flag: 'a' });
      ok++;
      if (ok % 200 === 0) console.log(JSON.stringify({ event: 'progress', ok, failed, remaining: pending.length - cursor }));
    } catch {
      failed++;
    } finally {
      await rm(mp3, { force: true });
      await rm(wav, { force: true });
    }
  }
}

await Promise.all(Array.from({ length: concurrency }, worker));
await writeFile(join(out, 'summary.json'), JSON.stringify({ recordings: files.length, matched: selected.length, ok, failed, finishedAt: new Date().toISOString() }, null, 2));
console.log(JSON.stringify({ event: 'done', ok, failed }));

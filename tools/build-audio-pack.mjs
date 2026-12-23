// Bulk audio pack builder: JMdict readings -> validated PCM WAV -> static pack.
//
// This is a build-time job, not a client path. It reuses the same provider
// request shape and the same duration gate as speech-service/provider.mjs, so
// a generated clip is the same bytes a runtime synthesis would have produced.
//
// Resumable: every finished reading is appended to state.jsonl and its file is
// renamed into place atomically. Restarting skips anything already on disk.
//
// Usage:
//   node --env-file-if-exists=speech-service/.env tools/build-audio-pack.mjs --scope all
//   node tools/build-audio-pack.mjs --status
//   node tools/build-audio-pack.mjs --max 20 --out output/audio-pack-smoke

import { createReadStream } from 'node:fs';
import { appendFile, mkdir, readFile, rename, writeFile, stat, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createGunzip } from 'node:zlib';
import { resolve, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { readPcmWav, joinPcmWavs } from '../modules/wav.js';
import {
  japaneseDurationLimit, speechEndpoint, speechVerificationEndpoint, speechVerificationRequest,
} from '../modules/speech-protocol.js';
import { speechTextKey } from '../modules/speech-validation.js';
import { toHiragana } from '../modules/pronunciation.js';

const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const flag = (name) => args.includes(name);

const out = resolve(option('--out', 'output/audio-pack'));
const scope = option('--scope', 'all');
const max = Number(option('--max', '0'));
const intervalMs = Number(option('--interval', '340'));
const concurrency = Number(option('--concurrency', '8'));
const shardSpec = option('--shard', '0/1');
const asrSamplePercent = Number(option('--asr-sample', '3'));
const maxAttempts = Number(option('--attempts', '4'));
const statusOnly = flag('--status');
const dryRun = flag('--dry-run');
const sha1 = (value) => createHash('sha1').update(value).digest('hex');

if (!['all', 'common'].includes(scope)) throw new Error('--scope must be all or common');
if (!Number.isFinite(intervalMs) || intervalMs < 200) throw new Error('--interval must be >= 200ms (RPM 180 cap)');
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 48) throw new Error('--concurrency must be 1..48');
const [shardIndex, shardCount] = shardSpec.split('/').map(Number);
if (!Number.isInteger(shardIndex) || !Number.isInteger(shardCount) || shardCount < 1 || shardCount > 8 ||
    shardIndex < 0 || shardIndex >= shardCount) throw new Error('--shard must be i/n with 0 <= i < n <= 8');
if (!Number.isFinite(asrSamplePercent) || asrSamplePercent < 0 || asrSamplePercent > 100) throw new Error('--asr-sample must be 0..100');

const paths = {
  state: join(out, 'state.jsonl'),
  failures: join(out, 'failures.jsonl'),
  index: join(out, 'index.json'),
  meta: join(out, 'meta.json'),
  log: join(out, 'run.log'),
};

function log(line) {
  const text = typeof line === 'string' ? line : JSON.stringify(line);
  console.log(text);
  return appendFile(paths.log, text + '\n').catch(() => {});
}

// ---------------------------------------------------------------- readings

function collectReadings() {
  return new Promise((resolvePromise, reject) => {
    const readings = new Set();
    const common = new Set();
    let buffer = '';
    const stream = createReadStream(resolve(root, 'dictionary-source/JMdict_e.gz')).pipe(createGunzip());
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buffer += chunk;
      // Only complete <entry> blocks are examined; keep the partial tail.
      const end = buffer.lastIndexOf('</entry>');
      if (end < 0) return;
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end);
      for (const entry of block.split('<entry>')) {
        if (!entry) continue;
        const isCommon = /<(?:ke|re)_pri>(news1|news2|ichi1|ichi2|spec1|spec2|gai1|gai2|nf\d\d)</.test(entry);
        if (scope === 'common' && !isCommon) continue;
        // Cards always carry hiragana keys (dictionaryKey applies toHiragana),
        // so normalize katakana readings instead of dropping them.
        for (const match of entry.matchAll(/<reb>([^<]*)<\/reb>/g)) {
          const reading = toHiragana(match[1]);
          readings.add(reading);
          if (isCommon) common.add(reading);
        }
      }
    });
    stream.on('error', reject);
    stream.on('end', () => {
      // Everyday vocabulary first: a 22-hour alphabetical run would spend its
      // first hours on rare あ-row words that never appear in a photo.
      const ranked = [...readings].sort((a, b) => (common.has(b) ? 1 : 0) - (common.has(a) ? 1 : 0) || (a < b ? -1 : a > b ? 1 : 0));
      resolvePromise({ readings: ranked, common: common.size, commonSet: common });
    });
  });
}

function usable(reading) {
  // Same shape the runtime provider accepts, minus the sentence wrapper.
  return typeof reading === 'string' && reading.length > 0 && reading.length <= 40 &&
    /^[\u3041-\u3096ー・ ]+$/.test(reading) && /[\u3041-\u3096]/.test(reading);
}

// ---------------------------------------------------------------- state

async function loadState() {
  try {
    const text = await readFile(paths.state, 'utf8');
    const done = new Set();
    let verified = 0;
    let bytes = 0;
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (row.s === 'ok') {
          done.add(row.r);
          bytes += row.b || 0;
          if (row.a === 1) verified++;
        }
      } catch { /* A torn final line is expected after a hard kill. */ }
    }
    return { done, verified, bytes };
  } catch (error) {
    if (error.code === 'ENOENT') return { done: new Set(), verified: 0, bytes: 0 };
    throw error;
  }
}

// ---------------------------------------------------------------- provider

let nextRequestAt = 0;
async function pace() {
  const now = Date.now();
  const start = Math.max(now, nextRequestAt);
  nextRequestAt = start + intervalMs;
  if (start > now) await sleep(start - now);
}

function settings() {
  return {
    apiKey: (process.env.DASHSCOPE_API_KEY || '').trim(),
    region: process.env.DASHSCOPE_REGION || 'cn',
    apiHost: process.env.DASHSCOPE_API_HOST || '',
    model: process.env.TTS_MODEL || 'qwen3-tts-flash',
    voice: process.env.TTS_VOICE || 'Cherry',
  };
}

const REASON = (error) => {
  const message = `${error?.name || ''} ${error?.message || ''}`;
  if (/timeout|timed out|超时/i.test(message)) return 'timeout';
  if (/429|较多|繁忙/i.test(message)) return 'busy';
  if (/401|403|密钥|权限/i.test(message)) return 'auth';
  if (/WAV|音频|发音/i.test(message)) return 'audio';
  return 'request';
};

async function synthesize(reading, config) {
  const body = JSON.stringify({
    model: config.model,
    input: { text: `${reading}。`, voice: config.voice, language_type: 'Japanese' },
  });
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await pace();
      const response = await fetch(speechEndpoint(config), {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(20000),
      });
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get('retry-after')) * 1000;
        await response.body?.cancel();
        await sleep(Math.max(intervalMs, Number.isFinite(retryAfter) ? Math.min(retryAfter, 30000) : 2000 * 2 ** attempt));
        lastError = new Error('429');
        continue;
      }
      if (response.status === 401 || response.status === 403) throw new Error('语音密钥或权限无效（HTTP ' + response.status + '）');
      if (!response.ok) { await response.body?.cancel(); throw new Error('TTS HTTP ' + response.status); }
      const result = await response.json();
      const url = new URL(result.output?.audio?.url || 'about:blank');
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.endsWith('.aliyuncs.com')) {
        throw new Error('语音服务未返回有效音频地址');
      }
      url.protocol = 'https:';
      const audio = await fetch(url.href, { redirect: 'error', signal: AbortSignal.timeout(15000) });
      if (!audio.ok) throw new Error('音频下载失败 HTTP ' + audio.status);
      const declared = Number(audio.headers.get('content-length'));
      if (declared > 2 * 1024 * 1024) throw new Error('音频超过上限');
      const bytes = Buffer.from(await audio.arrayBuffer());
      if (bytes.length < 44 || bytes.length > 2 * 1024 * 1024) throw new Error('音频数据为空或超限');
      const normalized = joinPcmWavs([bytes], 0);
      const wav = readPcmWav(normalized);
      const seconds = wav.pcm.length / wav.blockAlign / wav.sampleRate;
      const limit = japaneseDurationLimit(reading);
      if (!Number.isFinite(seconds) || seconds < 0.2 || seconds > limit) {
        throw new Error(`发音时长异常 ${seconds.toFixed(2)}s > ${limit.toFixed(2)}s`);
      }
      return { bytes: normalized, seconds, asrUrl: url.href, declared };
    } catch (error) {
      lastError = error;
      if (REASON(error) === 'auth') throw error;
      if (attempt < maxAttempts - 1) await sleep(Math.min(15000, 800 * 2 ** attempt));
    }
  }
  throw lastError;
}

// Sampled, reproducible ASR check. It never gates the write: the pack records
// whether a clip was transcribed, and the caller can re-run the sample later.
async function verifySample(reading, asrUrl, config, percent) {
  if (!percent || !asrUrl) return null;
  const bucket = parseInt(sha1(reading).slice(0, 4), 16) % 100;
  if (bucket >= percent) return null;
  try {
    await pace();
    const response = await fetch(speechVerificationEndpoint(config), {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(speechVerificationRequest(asrUrl)),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) return { ok: false, reason: 'HTTP ' + response.status };
    const body = await response.json();
    const transcript = speechTextKey(body?.choices?.[0]?.message?.content || '');
    return { ok: Boolean(transcript) && transcript === speechTextKey(reading), transcript };
  } catch (error) {
    return { ok: false, reason: REASON(error) };
  }
}

// ---------------------------------------------------------------- run

async function main() {
  await mkdir(out, { recursive: true });
  const config = settings();

  if (statusOnly) {
    const { done, verified, bytes } = await loadState();
    const files = await readdir(join(out, 'wav')).catch(() => []);
    await log({ event: 'status', done: done.size, verified, bytes, shards: files.length, out });
    return;
  }

  if (!config.apiKey) throw new Error('缺少 DASHSCOPE_API_KEY，请先配置 speech-service/.env');

  const collected = await collectReadings();
  const readings = collected.readings.filter(usable);
  const total = max > 0 ? Math.min(max, readings.length) : readings.length;
  const { done } = await loadState();
  // Shard on the deterministic reading order, then drop finished work, so two
  // processes started at different times still split the same way.
  const assigned = readings.slice(0, total).filter((_, index) => index % shardCount === shardIndex);
  const pending = assigned.filter((reading) => !done.has(reading));

  await log({
    event: 'plan', scope, edition: '2026-10-18', model: config.model, voice: config.voice,
    readings: readings.length, commonReadings: collected.common, selected: total,
    shard: shardSpec, alreadyDone: done.size, pending: pending.length, concurrency,
    commonPending: pending.filter((reading) => collected.commonSet.has(reading)).length,
    intervalMs, estimatedHours: Number((pending.length * intervalMs / 3600000).toFixed(2)),
    estimatedCost: Number((pending.reduce((sum, reading) => sum + [...reading].length, 0) / 10000 * 0.8).toFixed(2)),
    out,
  });
  if (dryRun) return;

  const started = Date.now();
  let ok = 0;
  let failed = 0;
  let verified = 0;
  let bytesWritten = 0;
  let asrChecked = 0;
  let completed = 0;
  let cursor = 0;
  let closing = false;
  process.on('SIGINT', () => { closing = true; });
  process.on('SIGTERM', () => { closing = true; });

  async function consume(reading) {
    const key = sha1(reading);
    const relative = `wav/${key.slice(0, 2)}/${key}.wav`;
    const target = join(out, relative);
    try {
      const clip = await synthesize(reading, config);
      await mkdir(join(out, 'wav', key.slice(0, 2)), { recursive: true });
      const temporary = `${target}.${process.pid}.${cursor}.tmp`;
      await writeFile(temporary, clip.bytes, { mode: 0o644 });
      await rename(temporary, target);
      const asr = await verifySample(reading, clip.asrUrl, config, asrSamplePercent);
      if (asr) { asrChecked++; if (asr.ok) verified++; }
      await appendFile(paths.state, JSON.stringify({
        r: reading, f: relative, b: clip.bytes.length, ms: Math.round(clip.seconds * 1000),
        n: clip.seconds.toFixed(3), k: config.model, v: config.voice, t: new Date().toISOString(),
        ...(asr ? { a: asr.ok ? 1 : 0, ...(asr.transcript && !asr.ok ? { x: asr.transcript.slice(0, 40) } : {}) } : {}),
        s: 'ok',
      }) + '\n');
      ok++;
      bytesWritten += clip.bytes.length;
    } catch (error) {
      failed++;
      await appendFile(paths.failures, JSON.stringify({
        r: reading, s: 'fail', e: REASON(error), m: String(error?.message || '').slice(0, 160),
        t: new Date().toISOString(),
      }) + '\n');
    }
  }

  // Latency per word is ~2.5s, so a serial loop wastes the 180 RPM budget.
  // A small pool keeps several provider calls in flight while pace() remains
  // the single global rate limiter.
  async function worker() {
    while (!closing) {
      const index = cursor++;
      if (index >= pending.length) return;
      await consume(pending[index]);
      completed++;
      if (completed % 50 === 0 || completed === pending.length) {
        const elapsed = Date.now() - started;
        const rate = completed / (elapsed / 60000);
        const remaining = pending.length - completed;
        await log({
          event: 'progress', done: ok, failed, asrChecked, verified,
          percent: Number((((done.size + ok) / total) * 100).toFixed(2)),
          ratePerMin: Number(rate.toFixed(1)),
          etaHours: Number((remaining / Math.max(rate, 0.01) / 60).toFixed(1)),
          mb: Number((bytesWritten / 1048576).toFixed(1)),
        });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
  if (closing) await log({ event: 'stopped', completed, remaining: pending.length - completed });

  const final = await loadState();
  await writeFile(paths.index, JSON.stringify({
    version: 1,
    scope,
    dictionary: { name: 'JMdict', edition: '2026-10-18' },
    provider: { model: config.model, voice: config.voice, region: config.region },
    format: 'pcm-wav',
    generatedAt: new Date().toISOString(),
    entries: final.done.size,
    verifiedSamples: final.verified,
    note: 'TTS-generated; duration-gated on every clip, ASR-checked on a reproducible sample. Not a human audition.',
    files: Object.fromEntries([...final.done].map((reading) => {
      const key = sha1(reading);
      return [reading, `wav/${key.slice(0, 2)}/${key}.wav`];
    })),
  }, null, 0));
  await writeFile(paths.meta, JSON.stringify({
    scope, model: config.model, voice: config.voice, intervalMs,
    finishedAt: new Date().toISOString(), ok, failed, asrChecked, verified,
    total: final.done.size, bytes: final.bytes,
  }, null, 2));
  await log({ event: 'finished', ok, failed, asrChecked, verified, total: final.done.size,
    hours: Number(((Date.now() - started) / 3600000).toFixed(2)), mb: Number((final.bytes / 1048576).toFixed(1)) });
  if (failed) process.exitCode = 1;
}

await main().catch(async (error) => {
  await log({ event: 'fatal', message: String(error?.message || error) });
  process.exitCode = 1;
});

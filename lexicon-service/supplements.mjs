// AI suggestions have their own identity and audio store. No record in this
// module is a JMdict entry, and repetition never promotes its trust level.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile, rename, unlink, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { isIP } from 'node:net';
import { readPcmWav, MAX_AUDIO_BYTES } from '../modules/wav.js';
import { japaneseDurationLimit } from '../modules/speech-protocol.js';
import { SPEECH_VALIDATION_VERSION } from '../modules/speech-validation.js';
import { toHiragana } from '../modules/pronunciation.js';
import { createVerifiedQueue, ServiceError } from '../speech-service/verified-queue.mjs';

export const SUPPLEMENT_VERSION = 1;
const sha = value => createHash('sha256').update(value).digest('hex');
const normalize = value => value.normalize('NFKC').trim().replace(/\s+/g, ' ');
const fail = (status, code) => new ServiceError(status, code, code);
const names = item => [...new Set([item.japanese, ...item.lookupNames])];
const contentId = item => sha(JSON.stringify([SUPPLEMENT_VERSION, item.japanese, item.reading, item.chinese, item.meaning]));
const recordItem = record => Object.fromEntries(['japanese', 'reading', 'chinese', 'meaning', 'objectDescription', 'lookupNames'].map(key => [key, record?.[key]]));
const japaneseName = value => /^[\p{L}\p{N}ー・ 々ヶヵ－-]+$/u.test(value) && /[\u3041-\u3096\u30a1-\u30fa\u3400-\u9fff]/.test(value);
const text = (value, max) => typeof value === 'string' && value.length <= max &&
  value.trim() && !/[\u0000-\u001f\u007f]/.test(value) ? normalize(value) : null;

export function supplementInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).some(key => !['id', 'japanese', 'reading', 'chinese', 'meaning', 'objectDescription', 'lookupNames'].includes(key))) throw fail(400, 'invalid-input');
  const japanese = text(value.japanese, 40), reading = text(value.reading, 40);
  const chinese = text(value.chinese, 40), rawMeaning = text(value.meaning, 160);
  const objectDescription = text(value.objectDescription, 160);
  if (!japanese || !japaneseName(japanese) || !reading ||
    !/^[\u3041-\u3096ー・ ]+$/.test(reading) || !/[\u3041-\u3096]/.test(reading) ||
    !chinese || !/[\u3400-\u9fff]/.test(chinese) || !rawMeaning || !/[a-z]/i.test(rawMeaning) ||
    !objectDescription || !Array.isArray(value.lookupNames) || value.lookupNames.length > 2 ||
    (value.id !== undefined && (!text(value.id, 64)))) throw fail(400, 'invalid-input');
  if (/^[\u3041-\u3096\u30a1-\u30faー・ ]+$/.test(japanese) && toHiragana(japanese) !== reading) throw fail(400, 'invalid-input');
  const lookupNames = [];
  for (const name of value.lookupNames) {
    const normalized = text(name, 40);
    if (!normalized || !japaneseName(normalized)) throw fail(400, 'invalid-input');
    if (normalized !== japanese && !lookupNames.includes(normalized)) lookupNames.push(normalized);
  }
  return { japanese, reading, chinese, meaning: rawMeaning.toLowerCase(), objectDescription, lookupNames };
}

function checkedAudio(bytes, reading) {
  const wav = readPcmWav(bytes);
  const duration = wav.pcm.length / wav.blockAlign / wav.sampleRate;
  if (!Number.isFinite(duration) || duration < 0.2 || duration > japaneseDurationLimit(reading)) throw fail(502, 'invalid-audio');
  return Buffer.from(bytes);
}

async function boundedResponse(response, limit) {
  if (Number(response.headers.get('content-length')) > limit) throw fail(502, 'invalid-audio');
  const reader = response.body?.getReader();
  if (!reader) throw fail(502, 'invalid-audio');
  const chunks = []; let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.length;
      if (length > limit) throw fail(502, 'invalid-audio');
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function openSupplementService(settings, dependencies) {
  const root = resolve(settings.directory);
  const maxEntries = settings.maxEntries ?? 5000, maxBytes = settings.maxBytes ?? 256 * 1024 * 1024;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 100000 ||
    !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 2 * 1024 * 1024 * 1024 ||
    typeof dependencies.formalConflict !== 'function') throw Error('Invalid supplement configuration');
  const endpoint = new URL(settings.speechUrl || 'http://127.0.0.1:18790/v1/speech');
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.pathname !== '/v1/speech' ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw Error('Supplement speech must use fixed loopback');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const entries = new Map(), fileSizes = new Map(); let totalBytes = 0; let persistence = Promise.resolve();
  const serialized = work => { const promise = persistence.then(work); persistence = promise.catch(() => {}); return promise; };
  const queue = createVerifiedQueue({ concurrency: settings.concurrency ?? 2, maxQueued: settings.maxQueued ?? 16,
    maxPerOwner: 4, queueTimeoutMs: settings.queueTimeoutMs ?? 4000, jobTimeoutMs: settings.jobTimeoutMs ?? 35000 });
  const filePath = id => join(root, `${id}.json`);
  const validRecord = record => {
    const item = supplementInput(recordItem(record));
    const id = contentId(item);
    if (record.id !== `ai:${id}` || record.source !== 'ai' || record.contentVersion !== SUPPLEMENT_VERSION ||
      record.validationVersion !== SPEECH_VALIDATION_VERSION || !['native', 'prebuilt', 'verified-tts'].includes(record.audioSource) ||
      record.audioPath !== `/v1/supplements/${id}/audio`) throw Error('Invalid supplement metadata');
    return { id, item };
  };
  async function readStored(id) {
    const file = filePath(id);
    const size = (await stat(file)).size;
    if (size > MAX_AUDIO_BYTES * 1.5 + 8192) throw Error('Invalid supplement size');
    const saved = JSON.parse(await readFile(file, 'utf8'));
    const checked = validRecord(saved.record);
    if (saved.schema !== 1 || checked.id !== id || typeof saved.audio !== 'string') throw Error('Invalid supplement record');
    const bytes = Buffer.from(saved.audio, 'base64');
    if (bytes.length !== saved.bytes || sha(bytes) !== saved.checksum) throw Error('Invalid supplement checksum');
    checkedAudio(bytes, checked.item.reading);
    return { record: saved.record, bytes, size };
  }
  for (const name of await readdir(root)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    if (fileSizes.size >= maxEntries) throw Error('Supplement store exceeds entry limit');
    const id = name.slice(0, -5), size = (await stat(filePath(id))).size;
    fileSizes.set(id, size); totalBytes += size;
    try {
      const saved = await readStored(id);
      entries.set(id, { record: saved.record, size: saved.size });
    } catch { /* Corrupt or stale records are never lookup hits; a prepare can replace them. */ }
  }
  if (totalBytes > maxBytes) throw Error('Supplement store exceeds byte limit');
  async function available(id) {
    if (!entries.has(id)) return null;
    try { return await readStored(id); }
    catch { entries.delete(id); return null; }
  }
  async function assertMissing(item) {
    const conflict = await dependencies.formalConflict(item);
    if (conflict !== false) throw fail(conflict === true ? 409 : 503, conflict === true ? 'formal-conflict' : 'dictionary-unavailable');
  }
  function matching(item) {
    return [...entries].filter(([, { record }]) => record.reading === item.reading && record.meaning === item.meaning &&
      record.chinese === item.chinese && names(record).includes(item.japanese));
  }
  function storedConflict(item) {
    return [...entries.values()].some(({ record }) => names(record).some(name => names(item).includes(name)) &&
      (record.reading !== item.reading || record.meaning !== item.meaning || record.chinese !== item.chinese));
  }
  async function lookup(value) {
    const item = supplementInput(value); await assertMissing(item);
    for (const [id] of matching(item)) {
      const saved = await available(id);
      if (saved) return saved.record;
    }
    if (storedConflict(item)) throw fail(409, 'supplement-conflict');
    return null;
  }
  async function prepare(value, owner) {
    const item = supplementInput(value); await assertMissing(item);
    const found = await lookup(item); if (found) return found;
    const id = contentId(item);
    return queue.run(id, owner, async signal => {
      await assertMissing(item);
      const previous = await lookup(item); if (previous) return previous;
      if (!fileSizes.has(id) && (fileSizes.size >= maxEntries || totalBytes >= maxBytes)) throw fail(507, 'storage-full');
      let audio;
      try { audio = await dependencies.staticAudio?.(item, signal); }
      catch { if (signal.aborted) throw fail(504, 'preparation-timeout'); }
      if (audio) {
        try {
          if (!['native', 'prebuilt'].includes(audio.source)) throw Error();
          audio = { bytes: checkedAudio(audio.bytes, item.reading), source: audio.source };
        } catch { audio = null; }
      }
      if (!audio) {
        const response = await (dependencies.request || fetch)(endpoint.href, {
          method: 'POST', headers: { 'Content-Type': 'application/json',
            ...(settings.speechToken ? { 'X-Study-Token': settings.speechToken } : {}) },
          body: JSON.stringify({ text: item.reading, card: { japanese: item.japanese, reading: item.reading, dictionaryStatus: 'ai' } }), signal,
        });
        if (!response.ok || response.headers.get('x-speech-validation') !== String(SPEECH_VALIDATION_VERSION)) throw fail(502, 'audio-unavailable');
        audio = { source: 'verified-tts', bytes: checkedAudio(await boundedResponse(response, MAX_AUDIO_BYTES), item.reading) };
      }
      if (signal.aborted) throw fail(504, 'preparation-timeout');
      const record = { id: `ai:${id}`, source: 'ai', contentVersion: SUPPLEMENT_VERSION, ...item,
        audioPath: `/v1/supplements/${id}/audio`, audioSource: audio.source, validationVersion: SPEECH_VALIDATION_VERSION };
      const body = JSON.stringify({ schema: 1, record, bytes: audio.bytes.length, checksum: sha(audio.bytes),
        audio: audio.bytes.toString('base64'), createdAt: new Date().toISOString() });
      const size = Buffer.byteLength(body);
      return serialized(async () => {
        if (signal.aborted) throw fail(504, 'preparation-timeout');
        await assertMissing(item);
        if (storedConflict(item)) throw fail(409, 'supplement-conflict');
        const oldSize = fileSizes.get(id) || 0;
        if ((!fileSizes.has(id) && fileSizes.size >= maxEntries) || totalBytes - oldSize + size > maxBytes) throw fail(507, 'storage-full');
        const temporary = join(root, `${id}.${randomUUID()}.tmp`);
        try {
          await writeFile(temporary, body, { flag: 'wx', mode: 0o600 });
          if (signal.aborted) throw fail(504, 'preparation-timeout');
          await rename(temporary, filePath(id));
        } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
        entries.set(id, { record, size }); fileSizes.set(id, size); totalBytes += size - oldSize;
        return record;
      });
    });
  }
  const rates = new Map(); let active = 0;
  async function handle(req, res) {
    const json = (status, value) => { if (!res.destroyed) { res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'X-Supplement-Version': String(SUPPLEMENT_VERSION),
    }); res.end(JSON.stringify({ apiVersion: 1, contentVersion: SUPPLEMENT_VERSION, ...value })); } };
    let counted = false;
    try {
      const peer = req.socket.remoteAddress || '', forwarded = req.headers['x-real-ip'];
      const owner = settings.trustLocalProxy && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer) && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : peer;
      const now = Date.now(); for (const [key, rate] of rates) if (rate.until <= now) rates.delete(key);
      const rate = rates.get(owner) || { count: 0, until: now + 60000 };
      if (active >= 16 || rate.count >= 120 || (!rates.has(owner) && rates.size >= 4096)) throw fail(429, 'busy');
      rate.count++; rates.set(owner, rate); active++; counted = true;
      const path = new URL(req.url, 'http://localhost').pathname;
      const audioMatch = /^\/v1\/supplements\/([a-f0-9]{64})\/audio$/.exec(path);
      if (req.method === 'GET' && audioMatch) {
        const saved = await available(audioMatch[1]);
        if (!saved) throw fail(404, 'not-found');
        await assertMissing(supplementInput(recordItem(saved.record)));
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': saved.bytes.length,
          'Cache-Control': 'no-store', 'X-Supplement-Version': '1', 'X-Supplement-Id': saved.record.id,
          'X-Audio-Source': saved.record.audioSource, 'X-Speech-Validation': String(saved.record.validationVersion) });
        res.end(saved.bytes); return;
      }
      if (path !== '/v1/supplements' || req.method !== 'POST') throw fail(404, 'not-found');
      if (!/^application\/json(?:;|$)/i.test(String(req.headers['content-type'] || ''))) throw fail(400, 'invalid-input');
      const chunks = []; let length = 0;
      const timer = setTimeout(() => req.destroy(), 5000);
      let input;
      try {
        for await (const chunk of req) { length += chunk.length; if (length > 16384) throw fail(413, 'body-too-large'); chunks.push(chunk); }
        try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw fail(400, 'invalid-input'); }
      } finally { clearTimeout(timer); }
      if (!input || input.apiVersion !== 1 || !['lookup', 'prepare'].includes(input.action) ||
        Object.keys(input).some(key => !['apiVersion', 'action', input.action === 'lookup' ? 'items' : 'item'].includes(key))) throw fail(400, 'invalid-input');
      if (input.action === 'lookup') {
        if (!Array.isArray(input.items) || input.items.length > 10) throw fail(400, 'invalid-input');
        const ids = new Set();
        const results = [];
        for (const item of input.items) {
          if (!text(item?.id, 64) || ids.has(item.id)) throw fail(400, 'invalid-input');
          ids.add(item.id);
          try { const record = await lookup(item); results.push({ id: item.id, status: record ? 'hit' : 'miss', ...(record ? { record } : {}) }); }
          catch (error) { if (![400, 409].includes(error.status)) throw error; results.push({ id: item.id, status: 'blocked', reason: error.code }); }
        }
        json(200, { results });
      } else json(200, { status: 'ready', record: await prepare(input.item, owner) });
    } catch (error) {
      const code = ['invalid-input', 'formal-conflict', 'supplement-conflict', 'dictionary-unavailable', 'body-too-large',
        'storage-full', 'busy', 'not-found', 'preparation-timeout', 'invalid-audio', 'audio-unavailable'].includes(error?.code) ? error.code : 'preparation-failed';
      json(error instanceof ServiceError ? error.status : 503, { status: ['invalid-input', 'formal-conflict', 'supplement-conflict'].includes(code) ? 'blocked' : 'error', reason: code });
    } finally { if (counted) active--; }
  }
  return { handle, lookup, prepare, close: () => queue.close(), stats: () => ({ entries: entries.size, bytes: totalBytes, queue: queue.stats() }) };
}

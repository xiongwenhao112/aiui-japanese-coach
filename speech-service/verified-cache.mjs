import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, lstat, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { MAX_AUDIO_BYTES, readPcmWav } from '../modules/wav.js';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const validKey = (key) => /^[a-f0-9]{64}$/.test(key);

// A single atomic record keeps verified metadata and its exact audio together.
// The directory belongs to this service, never to an HTTP static-file handler.
export async function openVerifiedCache(directory, options = {}) {
  const root = resolve(directory);
  const maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
  const maxEntries = options.maxEntries ?? 5000;
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || !Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new Error('Invalid speech cache limits');
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const entries = new Map();
  let totalBytes = 0;
  let chain = Promise.resolve();
  const serialized = (work) => {
    const pending = chain.then(work);
    chain = pending.catch(() => {});
    return pending;
  };
  const remove = async (key) => {
    const item = entries.get(key);
    await unlink(join(root, `${key}.json`)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    if (item) totalBytes -= item.size;
    entries.delete(key);
  };
  const prune = async () => {
    while (entries.size > maxEntries || totalBytes > maxBytes) {
      const oldest = [...entries].sort((a, b) => a[1].usedAt - b[1].usedAt)[0];
      if (!oldest) break;
      await remove(oldest[0]);
    }
  };
  for (const name of await readdir(root)) {
    if (/^(?:[a-f0-9]{64}|daily-budget)\.[a-f0-9-]+\.tmp$/.test(name)) {
      await unlink(join(root, name));
      continue;
    }
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const stat = await lstat(join(root, name));
    if (!stat.isFile() || stat.size > MAX_AUDIO_BYTES * 1.5 + 8192) {
      await unlink(join(root, name));
      continue;
    }
    entries.set(name.slice(0, -5), { size: stat.size, usedAt: stat.mtimeMs });
    totalBytes += stat.size;
  }
  await prune();
  return {
    async dailyStats(limit, now = Date.now()) {
      return serialized(async () => {
        const date = new Date(now).toISOString().slice(0, 10);
        try {
          const file = join(root, 'daily-budget.json');
          const stat = await lstat(file);
          if (!stat.isFile() || stat.size > 1024) throw new Error('Invalid daily budget');
          const value = JSON.parse(await readFile(file, 'utf8'));
          if (!/^\d{4}-\d{2}-\d{2}$/.test(value.date) || !Number.isInteger(value.count) || value.count < 0) throw new Error('Invalid daily budget');
          const used = value.date >= date ? value.count : 0;
          return { date, used, limit, remaining: Math.max(0, limit - used), available: true, unit: 'preparation-jobs-not-currency' };
        } catch (error) {
          if (error.code === 'ENOENT') return { date, used: 0, limit, remaining: limit, available: true, unit: 'preparation-jobs-not-currency' };
          return { date, used: null, limit, remaining: null, available: false, unit: 'preparation-jobs-not-currency' };
        }
      });
    },
    async reserveDaily(limit, now = Date.now()) {
      if (!Number.isInteger(limit) || limit < 1) throw new Error('Invalid daily preparation limit');
      return serialized(async () => {
        const date = new Date(now).toISOString().slice(0, 10);
        const path = join(root, 'daily-budget.json');
        let budget = { date, count: 0 };
        try {
          const stat = await lstat(path);
          if (!stat.isFile() || stat.size > 1024) throw new Error('Invalid daily budget');
          const saved = JSON.parse(await readFile(path, 'utf8'));
          if (!/^\d{4}-\d{2}-\d{2}$/.test(saved.date) || !Number.isInteger(saved.count) || saved.count < 0) {
            throw new Error('Invalid daily budget');
          }
          if (saved.date >= date) budget = saved;
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (budget.count >= limit) return false;
        budget.count++;
        const temporary = join(root, `daily-budget.${randomUUID()}.tmp`);
        try {
          await writeFile(temporary, JSON.stringify(budget), { mode: 0o600, flag: 'wx' });
          await rename(temporary, path);
        } finally { await unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
        return true;
      });
    },
    async get(key, validationVersion) {
      if (!validKey(key)) throw new Error('Invalid cache key');
      return serialized(async () => {
        if (!entries.has(key)) return null;
        try {
          const file = join(root, `${key}.json`);
          const stat = await lstat(file);
          if (!stat.isFile() || stat.size > MAX_AUDIO_BYTES * 1.5 + 8192) throw new Error('Invalid cache record');
          const record = JSON.parse(await readFile(file, 'utf8'));
          if (record.key !== key || record.validationVersion !== validationVersion || record.verified !== true ||
              typeof record.audio !== 'string' || record.audio.length > MAX_AUDIO_BYTES * 1.5) throw new Error('Invalid cache metadata');
          const bytes = Buffer.from(record.audio, 'base64');
          if (record.bytes !== bytes.length || record.checksum !== sha256(bytes)) throw new Error('Cache checksum mismatch');
          readPcmWav(bytes);
          entries.get(key).usedAt = Date.now();
          return bytes;
        } catch {
          await remove(key);
          return null;
        }
      });
    },
    async put(key, validationVersion, bytes) {
      if (!validKey(key)) throw new Error('Invalid cache key');
      readPcmWav(bytes);
      return serialized(async () => {
        const body = JSON.stringify({ key, validationVersion, verified: true, createdAt: Date.now(),
          checksum: sha256(bytes), bytes: bytes.length, audio: Buffer.from(bytes).toString('base64') });
        const size = Buffer.byteLength(body);
        if (size > maxBytes) return false;
        const temporary = join(root, `${key}.${randomUUID()}.tmp`);
        try {
          await writeFile(temporary, body, { mode: 0o600, flag: 'wx' });
          await rename(temporary, join(root, `${key}.json`));
        } finally { await unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
        if (entries.has(key)) totalBytes -= entries.get(key).size;
        entries.set(key, { size, usedAt: Date.now() });
        totalBytes += size;
        await prune();
        return entries.has(key);
      });
    },
    stats() { return { entries: entries.size, bytes: totalBytes, maxEntries, maxBytes }; },
  };
}

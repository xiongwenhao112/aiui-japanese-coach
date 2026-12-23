import { toHiragana } from './pronunciation.js';

export const dictionaryKey = (value) => toHiragana(typeof value === 'string' ? value.normalize('NFKC') : '');
export function dictionaryBucket(value, count = 256) {
  let hash = 0;
  for (let index = 0; index < value.length; index++) hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  return hash % count;
}

// Do not flatten spelling/reading/sense restrictions into a Cartesian product.
export function entryCandidates(entry, entryId, query) {
  const key = dictionaryKey(query);
  const forms = entry.k.filter(([form]) => dictionaryKey(form) === key);
  const literal = forms.length > 0;
  const result = [];
  for (const [readingIndex, [reading, restrictions, kanaOnly, common, info]] of entry.r.entries()) {
    if (!/^[\u3041-\u3096ー・\s]+$/.test(dictionaryKey(reading))) continue;
    if (info.some((tag) => ['ok', 'rk', 'sk'].includes(tag))) continue;
    if (literal ? kanaOnly || (restrictions.length && !forms.some(([form]) => restrictions.includes(form)))
      : dictionaryKey(reading) !== key) continue;
    for (let number = 0; number < entry.s.length; number++) {
      const [spellings, readings, pos, glosses, misc, fields] = entry.s[number];
      if (readings.length && !readings.includes(reading)) continue;
      const legalForms = literal ? forms.map(([form]) => form)
        : entry.k.map(([form]) => form).filter((form) => !restrictions.length || restrictions.includes(form));
      if (spellings.length && !legalForms.some((form) => spellings.includes(form))) continue;
      if (!glosses.length || misc.some((tag) => ['arch', 'obs', 'obsc', 'rare'].includes(tag))) continue;
      const written = entry.k.filter(([form, , tags]) => legalForms.includes(form) &&
        (!spellings.length || spellings.includes(form)) && !tags.some((tag) => ['oK', 'rK', 'iK', 'sK'].includes(tag)));
      written.sort((a, b) => Number(b[1]) - Number(a[1]));
      // A reading search must return an actual legal spelling for that reading
      // and sense, rather than copying an invented source compound into a card.
      const japanese = literal ? (forms.find(([form]) => !spellings.length || spellings.includes(form))?.[0] || query)
        : kanaOnly || misc.includes('uk') ? reading : written[0]?.[0] || reading;
      result.push({ key: `${entryId}:${readingIndex}:${number}`,
        entryId: String(entryId), sense: number, japanese, reading: dictionaryKey(reading),
        gloss: glosses.join('; '), pos, fields,
        common: common || forms.some(([, priority]) => priority),
      });
    }
  }
  return result;
}

export function createDictionary(info, readShard, cacheLimit = 8, hot,
  locate = (group, key) => dictionaryBucket(key, info.buckets),
  resolveIds = (index, query) => Object.prototype.hasOwnProperty.call(index, query) ? index[query] : []) {
  hot = hot?.edition === info.edition ? hot : undefined;
  const cache = new Map();
  const pending = new Map();
  const lookups = new Map();
  let epoch = 0;
  let loads = 0;
  async function shard(group, number) {
    const key = `${group}:${number}`;
    if (cache.has(key)) {
      const value = cache.get(key); cache.delete(key); cache.set(key, value); return value;
    }
    if (pending.has(key)) return pending.get(key);
    const started = epoch;
    const promise = Promise.resolve().then(() => readShard(group, number)).then((value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('词典数据损坏，请重新导入应用。');
      loads++;
      if (epoch === started) {
        cache.set(key, value);
        while (cache.size > cacheLimit) cache.delete(cache.keys().next().value);
      }
      return value;
    }).finally(() => { if (pending.get(key) === promise) pending.delete(key); });
    pending.set(key, promise);
    return promise;
  }
  return {
    info,
    async lookup(japanese, readingHint = '', limit = 16) {
      const query = dictionaryKey(japanese);
      if (!query || query.length > 80) return [];
      const started = epoch;
      const cached = lookups.get(query);
      const index = cached ? null : hot && Object.prototype.hasOwnProperty.call(hot.index, query)
        ? hot.index : await shard('index', locate('index', query));
      const ids = cached ? [] : resolveIds(index, query);
      const candidates = cached || [];
      // Different objects are already looked up concurrently. Avoid fanning
      // out every homophone entry into more simultaneous shard parses.
      if (!cached) for (const id of ids) {
        const entries = hot && Object.prototype.hasOwnProperty.call(hot.entries, String(id))
          ? hot.entries : await shard('entries', locate('entries', String(id)));
        const entry = entries[String(id)];
        if (!entry) throw new Error('词典索引不完整，请重新导入应用。');
        candidates.push(...entryCandidates(entry, id, japanese));
      }
      if (epoch === started && candidates.length <= 128) {
        lookups.delete(query); lookups.set(query, candidates);
        while (lookups.size > 64) lookups.delete(lookups.keys().next().value);
      }
      const hint = dictionaryKey(readingHint);
      return [...candidates].sort((a, b) => Number(b.reading === hint) - Number(a.reading === hint) ||
        Number(b.common) - Number(a.common)).slice(0, limit).map((candidate) => ({ ...candidate,
          pos: [...candidate.pos], fields: [...candidate.fields] }));
    },
    invalidate(japanese) { lookups.delete(dictionaryKey(japanese)); },
    clear() { epoch++; cache.clear(); pending.clear(); lookups.clear(); },
    stats() { return { loads, cachedShards: cache.size, pendingShards: pending.size, cachedLookups: lookups.size }; },
  };
}

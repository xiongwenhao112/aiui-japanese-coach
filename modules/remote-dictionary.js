import { dictionaryKey } from './dictionary.js';

function failure(code, message) { const error = new Error(message); error.name = 'DictionaryUnavailable'; error.code = code; return error; }
function copy(value) { return value.map((item) => ({ ...item, pos: [...item.pos], fields: [...item.fields], ...(item.reviewedChinese ? { reviewedChinese: { ...item.reviewedChinese } } : {}) })); }
function validCandidates(value) {
  return Array.isArray(value) && value.length <= 64 && value.every((item) => item &&
    /^\d+:\d+:\d+$/.test(item.key) && /^\d+$/.test(item.entryId) && Number.isInteger(item.sense) && item.sense >= 0 &&
    typeof item.japanese === 'string' && item.japanese.length > 0 && item.japanese.length <= 160 &&
    typeof item.reading === 'string' && /^[\u3041-\u3096ー・\s]+$/.test(item.reading) && item.reading.length <= 160 &&
    typeof item.gloss === 'string' && item.gloss.length <= 10000 && typeof item.common === 'boolean' &&
    (item.reviewedChinese === undefined || ['reviewed', 'legacy-curated-import'].includes(item.reviewedChinese?.source) && typeof item.reviewedChinese.text === 'string' && /^[^\r\n\t]{1,40}$/.test(item.reviewedChinese.text) && /[\u3400-\u9fff]/.test(item.reviewedChinese.text) && /^\d+$/.test(item.reviewedChinese.version)) &&
    ['pos', 'fields'].every((key) => Array.isArray(item[key]) && item[key].length <= 64 && item[key].every((s) => typeof s === 'string' && s.length <= 160)));
}

export function createRemoteDictionary(settings, deviceApis, fetcher = (...args) => fetch(...args)) {
  const endpoint = new URL(settings.endpoint);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('在线词典需要有效的HTTPS地址。');
  const info = { ...settings.info, remote: true };
  const cache = new Map(); const pending = new Map(); const queued = [];
  const storageKey = `jmdict-online-v1:${endpoint.href}`;
  const ttl = settings.cacheTtlMs || 86400000;
  let timer; let active = false; const cancellations = new Set(); let glossaryVersion; let versionProbe; let generation = 0; let requests = 0; let restored = false;
  function restore() {
    if (restored) return; restored = true;
    try {
      const saved = deviceApis?.getStorageSync?.(storageKey);
      if (saved?.version !== 2 || saved.edition !== info.edition || !Array.isArray(saved.items)) return;
      glossaryVersion = /^\d+$/.test(saved.glossaryVersion) ? saved.glossaryVersion : undefined;
      for (const [key, item] of saved.items.slice(-64)) if (typeof key === 'string' && key.length <= 350 &&
        item?.expires > Date.now() && validCandidates(item.value)) cache.set(key, item);
    } catch { /* Storage is optional on hosts without device persistence. */ }
  }
  function save() {
    try { deviceApis?.setStorageSync?.(storageKey, { version: 2, edition: info.edition, glossaryVersion, items: [...cache] }); } catch { /* Memory cache still works. */ }
  }
  function post(queries, feedback) {
    const url = feedback ? new URL('./feedback', endpoint).href : endpoint.href;
    const data = JSON.stringify(feedback || { queries });
    return new Promise((resolve, reject) => {
      let settled = false; let task; let controller;
      const stop = () => { try { task?.abort(); controller?.abort(); } catch { /* Already stopped. */ } };
      const finish = (error, value) => {
        if (settled) return; settled = true; clearTimeout(timeout); cancellations.delete(cancel);
        if (error) reject(error); else resolve(value);
      };
      const timeout = setTimeout(() => { finish(failure('timeout', '在线查词超时，点选重试，无需重拍。')); stop(); }, settings.timeoutMs || 8000);
      const cancel = () => { finish(failure('cancelled', '查词已取消。')); stop(); };
      cancellations.add(cancel);
      const success = (status, value) => {
        if (status < 200 || status >= 300) { finish(failure('http', status === 429 ? '查词请求较多，请稍后重试。' : '在线词典暂不可用，点选重试。')); return; }
        try { finish(null, typeof value === 'string' ? JSON.parse(value) : value); }
        catch { finish(failure('format', '词典返回格式异常，请重试。')); }
      };
      const fail = () => finish(failure('network', '在线查词连接失败，请检查网络后重试。'));
      try {
        if (typeof deviceApis?.request === 'function') {
          task = deviceApis.request({ url, method: 'POST', header: { 'Content-Type': 'application/json' },
            data, responseType: 'text', dataType: 'json', timeout: settings.timeoutMs || 8000,
            success: (res) => success(Number(res.statusCode), res.data), fail });
        } else {
          controller = new AbortController();
          fetcher(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: data, signal: controller.signal }).then(async (res) => success(res.status, await res.text())).catch(fail);
        }
      } catch { fail(); }
    });
  }
  function schedule() { if (!active && !timer && queued.length) timer = setTimeout(flush, 10); }
  async function flush() {
    timer = undefined; if (active || !queued.length) return;
    active = true;
    const batch = queued.splice(0, 32); const ticket = generation; const started = Date.now();
    try {
      requests++;
      const body = await post(batch.map((item, index) => ({ id: String(index), ...item.query })));
      if (ticket !== generation) throw failure('cancelled', '查词已取消。');
      if (body?.apiVersion !== 1 || typeof body.dictionary?.edition !== 'string' || body.dictionary.edition.length > 40 ||
        !Number.isInteger(body.dictionary.entries) || body.dictionary.entries < 200000 ||
        !Array.isArray(body.results) || body.results.length !== batch.length) throw failure('format', '词典返回格式异常，请重试。');
      const resultMap = new Map();
      for (const result of body.results) {
        if (typeof result?.id !== 'string' || resultMap.has(result.id) || !validCandidates(result.candidates)) throw failure('format', '词典返回格式异常，请重试。');
        resultMap.set(result.id, result.candidates);
      }
      if (batch.some((_, i) => !resultMap.has(String(i)))) throw failure('format', '词典返回不完整，请重试。');
      if (body.glossaryVersion !== undefined && !/^\d+$/.test(body.glossaryVersion)) throw failure('format', '词典版本异常，请重试。');
      if (info.edition !== body.dictionary.edition || glossaryVersion !== body.glossaryVersion) cache.clear();
      glossaryVersion = body.glossaryVersion;
      for (const candidates of resultMap.values()) for (const candidate of candidates) if (candidate.reviewedChinese && candidate.reviewedChinese.version !== glossaryVersion) throw failure('format', '释义版本异常，请重试。');
      info.edition = body.dictionary.edition; info.entries = body.dictionary.entries;
      batch.forEach((item, index) => {
        const value = resultMap.get(String(index));
        cache.delete(item.key); cache.set(item.key, { value, expires: Date.now() + ttl });
        while (cache.size > 64) cache.delete(cache.keys().next().value);
        item.resolve(copy(value));
      });
      save();
      console.info('[AIUI dictionary]', JSON.stringify({ transport: deviceApis?.request ? 'wx.request' : 'fetch', queries: batch.length, elapsedMs: Date.now() - started }));
    } catch (error) { batch.forEach((item) => item.reject(error)); }
    finally { for (const item of batch) if (pending.get(item.key)?.promise === item.promise) pending.delete(item.key); active = false; schedule(); }
  }
  function cancel() {
    generation++; if (timer !== undefined) clearTimeout(timer); timer = undefined;
    for (const item of queued.splice(0)) { pending.delete(item.key); item.reject(failure('cancelled', '查词已取消。')); }
    for (const cancel of [...cancellations]) cancel();
    versionProbe = undefined;
    // New work must not attach to an old in-flight promise.
    pending.clear();
  }
  async function validateVersion() {
    // Revalidate cached glosses before reuse. A revoked meaning must not remain
    // authoritative for the one-day lookup TTL, even after app recreation.
    if (glossaryVersion === undefined) return;
    if (versionProbe) return versionProbe;
    const ticket = generation;
    const promise = post([]).then((body) => {
      if (ticket !== generation) throw failure('cancelled', '查词已取消。');
      if (body?.apiVersion !== 1 || !/^\d+$/.test(body.glossaryVersion) || typeof body.dictionary?.edition !== 'string') throw failure('format', '词典版本异常，请重试。');
      if (glossaryVersion !== body.glossaryVersion || info.edition !== body.dictionary.edition) { cache.clear(); glossaryVersion = body.glossaryVersion; info.edition = body.dictionary.edition; save(); }
    }).finally(() => { if (versionProbe === promise) versionProbe = undefined; });
    versionProbe = promise;
    return promise;
  }
  return {
    info,
    async lookup(japanese, readingHint = '', limit = 16) {
      restore();
      const name = dictionaryKey(japanese); const reading = dictionaryKey(readingHint);
      if (!name || name.length > 80) return Promise.resolve([]);
      const query = { japanese: name, reading: reading.slice(0, 80), limit: Math.max(1, Math.min(64, Math.trunc(limit) || 16)) };
      const key = JSON.stringify(query);
      if (cache.has(key)) await validateVersion();
      const hit = cache.get(key);
      if (hit && hit.expires > Date.now()) { cache.delete(key); cache.set(key, hit); return Promise.resolve(copy(hit.value)); }
      cache.delete(key);
      if (pending.has(key)) return pending.get(key).promise.then(copy);
      const item = { key, query };
      item.promise = new Promise((resolve, reject) => { item.resolve = resolve; item.reject = reject; });
      pending.set(key, item); queued.push(item); schedule(); return item.promise;
    },
    async submitFeedback(card, category) {
      if (card?.dictionaryStatus !== 'matched' || !/^\d+:\d+:\d+$/.test(card.dictionaryCandidate) ||
        !['object', 'meaning', 'pronunciation'].includes(category)) throw failure('identity', '仅支持已匹配词条的反馈。');
      const receipt = await post(null, { candidateKey: card.dictionaryCandidate, reading: card.reading,
        edition: card.dictionaryEdition, category });
      if (receipt?.status !== 'pending' || typeof receipt.id !== 'string') throw failure('format', '反馈未确认，请稍后重试。');
      return receipt;
    },
    cancel,
    invalidate(japanese) {
      restore();
      const name = dictionaryKey(japanese);
      for (const key of cache.keys()) {
        try { if (JSON.parse(key).japanese === name) cache.delete(key); }
        catch { cache.delete(key); }
      }
      save();
    },
    clear() { cancel(); cache.clear(); },
    stats() { return { requests, cachedLookups: cache.size, pendingLookups: pending.size }; },
  };
}

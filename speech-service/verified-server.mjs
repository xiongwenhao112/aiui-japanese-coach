import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createBailianSpeech } from '../modules/bailian-speech.js';
import { SPEECH_VALIDATION_VERSION } from '../modules/speech-validation.js';
import { japaneseDurationLimit } from '../modules/speech-protocol.js';
import { readPcmWav } from '../modules/wav.js';
import { openVerifiedCache, sha256 } from './verified-cache.mjs';
import { createVerifiedQueue, ServiceError } from './verified-queue.mjs';
import { createVerifiedMetrics, validTrace, parseExperienceBatch } from './verified-metrics.mjs';
import { classifySpeechFailure } from './speech-failure.mjs';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const sameToken = (actual, expected) => {
  const a = Buffer.from(typeof actual === 'string' ? actual : '');
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};
function badCard() { return new ServiceError(400, 'INVALID_WORD', '请提交已确认的词条及对应平假名。'); }
function validateInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some((key) => !['text', 'card'].includes(key))) throw badCard();
  const { text, card } = value;
  if (typeof text !== 'string' || text.length > 80 || !/^[\u3041-\u3096ー・ ]+$/.test(text) ||
      !/[\u3041-\u3096]/.test(text) || !card || typeof card !== 'object' || Array.isArray(card)) throw badCard();
  const allowed = ['japanese', 'hiragana', 'reading', 'dictionaryStatus', 'dictionaryCandidate', 'dictionaryEntryId', 'dictionarySense', 'dictionaryEdition'];
  if (Object.keys(card).some((key) => !allowed.includes(key)) ||
      typeof card.japanese !== 'string' || !card.japanese.trim() || card.japanese.length > 80 ||
      !/^[\p{L}\p{N}ー・ 々ヶヵ－-]+$/u.test(card.japanese) ||
      !['matched', 'ai'].includes(card.dictionaryStatus) ||
      (card.hiragana ?? card.reading) !== text ||
      (card.hiragana !== undefined && card.hiragana !== text) ||
      (card.reading !== undefined && card.reading !== text)) throw badCard();
  if (card.dictionaryStatus === 'matched' && (typeof card.dictionaryCandidate !== 'string' ||
      !/^\d+:\d+:\d+$/.test(card.dictionaryCandidate) || card.dictionaryCandidate.length > 64)) throw badCard();
  if ((card.dictionaryEntryId !== undefined && (typeof card.dictionaryEntryId !== 'string' || !/^\d{1,32}$/.test(card.dictionaryEntryId))) ||
      (card.dictionarySense !== undefined && (!Number.isInteger(card.dictionarySense) || card.dictionarySense < 0)) ||
      (card.dictionaryEdition !== undefined && (typeof card.dictionaryEdition !== 'string' || card.dictionaryEdition.length > 80))) throw badCard();
  return { text, card };
}
async function trustedWord(input, dictionary) {
  const { text, card } = validateInput(input);
  if (card.dictionaryStatus === 'ai') {
    // Never trust arbitrary client kanji as an allowed ASR transcript.
    return { text, card: { japanese: text, reading: text, dictionaryStatus: 'ai' }, edition: '' };
  }
  if (!dictionary?.lookup) throw new ServiceError(503, 'DICTIONARY_UNAVAILABLE', '词条核对服务暂不可用，请稍后重试。', 3);
  const candidates = await dictionary.lookup(card.japanese, text, 64);
  const candidate = candidates.find((item) => item.key === card.dictionaryCandidate && item.reading === text);
  if (!candidate) throw new ServiceError(422, 'WORD_MISMATCH', '词条或读音已更新，请重新核对。');
  return { text, edition: String(dictionary.info?.edition || ''), card: {
    japanese: candidate.japanese, reading: text, dictionaryStatus: 'matched',
    dictionaryCandidate: candidate.key, dictionaryEntryId: candidate.entryId, dictionarySense: candidate.sense,
  } };
}
function cacheIdentity(word, settings, validationVersion) {
  return sha256(JSON.stringify([validationVersion, word.text, word.card.japanese, word.card.dictionaryStatus,
    word.card.dictionaryCandidate || '', word.edition, settings.region || 'cn', settings.apiHost || '',
    settings.model || 'qwen3-tts-flash', settings.voice || 'Cherry']));
}

// request is an injected upstream transport for tests; production uses fetch.
export async function createVerifiedSpeechServer(settings = {}, dependencies = {}) {
  const validationVersion = SPEECH_VALIDATION_VERSION;
  const cache = dependencies.cache || await openVerifiedCache(settings.cacheDirectory || './var/verified-speech', {
    maxBytes: settings.cacheMaxBytes, maxEntries: settings.cacheMaxEntries,
  });
  const queue = createVerifiedQueue(settings);
  const dictionary = dependencies.dictionary;
  const speech = createBailianSpeech({ ...settings, parallelVerification: true, retryNetworkErrors: true,
    timeoutMs: settings.timeoutMs ?? 30000, requestTimeoutMs: settings.requestTimeoutMs ?? 15000 },
  dependencies.request || fetch, {}, dictionary);
  const rates = new Map();
  const telemetryRates = new Map();
  const metrics = createVerifiedMetrics();
  let telemetryMinute = { until: 0, count: 0 };
  const inflight = new Map();
  const logger = dependencies.logger || ((value) => console.info(JSON.stringify(value)));
  let activeHttp = 0;
  const requestsPerMinute = settings.requestsPerMinute ?? 120;
  const maxHttpPerIp = settings.maxHttpPerIp ?? 12;
  const maxHttpActive = settings.maxHttpActive ?? 128;
  const dailyPreparations = settings.dailyPreparations ?? 1000;
  const server = createServer(async (req, res) => {
    const requestId = randomUUID();
    const started = Date.now();
    const traceId = validTrace(req.headers['x-experience-trace']) ? req.headers['x-experience-trace'] : undefined;
    let cacheStatus = 'none', resultCode, failure, observed = false;
    if (req.method === 'POST' && req.url === '/v1/speech') {
      const observe = (cancelled = false) => {
        if (observed) return;
        observed = true;
        const value = { event: 'speech', requestId, ...(traceId ? { traceId } : {}),
          status: cancelled ? 499 : res.statusCode, ...(resultCode ? { code: resultCode } : {}),
          ...(failure || {}), cache: cacheStatus, elapsedMs: Date.now() - started };
        metrics.speech(value);
        logger(value);
      };
      res.once('finish', () => observe());
      res.once('close', () => observe(!res.writableFinished));
    }
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Access-Control-Allow-Origin', settings.corsOrigin || '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Study-Token, X-Experience-Trace');
    res.setHeader('Access-Control-Expose-Headers', 'X-Speech-Validation, X-Speech-Cache, X-Request-Id, Retry-After');
    res.setHeader('Cache-Control', 'no-store');
    const json = (status, value) => {
      if (res.destroyed || res.writableEnded) return;
      resultCode = value.code;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(value));
    };
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method === 'GET' && req.url === '/health') {
      json(settings.apiKey ? 200 : 503, { ok: Boolean(settings.apiKey), service: 'aiui-verified-speech',
        apiVersion: 1, validationVersion, dictionaryConfigured: Boolean(dictionary),
        cache: cache.stats(), queue: queue.stats() });
      return;
    }
    if (req.method === 'GET' && req.url === '/internal/metrics') {
      res.removeHeader('Access-Control-Allow-Origin');
      // Nginx also connects from loopback. A proxied request is never admin.
      const proxied = Object.keys(req.headers).some((key) => key === 'forwarded' || key === 'x-real-ip' ||
        key.startsWith('x-forwarded-'));
      if (!LOOPBACK.has(req.socket.remoteAddress) || proxied ||
          (settings.monitorToken && !sameToken(req.headers['x-monitor-token'], settings.monitorToken))) {
        json(403, { code: 'FORBIDDEN', error: '仅允许本机监控。' }); return;
      }
      const snapshot = metrics.snapshot();
      json(200, { ...snapshot, cache: cache.stats(), queue: queue.stats(), activeHttp,
        dailyBudget: await cache.dailyStats(dailyPreparations) });
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/experience') {
      if (settings.clientToken && !sameToken(req.headers['x-study-token'], settings.clientToken)) {
        metrics.rejectedExperience(); json(401, { code: 'UNAUTHORIZED' }); return;
      }
      const peer = req.socket.remoteAddress || 'unknown';
      const forwarded = req.headers['x-real-ip'];
      const ip = settings.trustLocalProxy && LOOPBACK.has(peer) && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : peer;
      const now = Date.now();
      for (const [key, value] of telemetryRates) if (value.until <= now) telemetryRates.delete(key);
      if (telemetryMinute.until <= now) telemetryMinute = { until: now + 60000, count: 0 };
      const rate = telemetryRates.get(ip) || { until: now + 60000, count: 0 };
      if (rate.count >= 60 || telemetryMinute.count >= 600 || (!telemetryRates.has(ip) && telemetryRates.size >= 1024)) {
        metrics.rejectedExperience(); res.setHeader('Retry-After', '60'); json(429, { code: 'RATE_LIMITED' }); return;
      }
      rate.count++; telemetryMinute.count++; telemetryRates.set(ip, rate);
      try {
        if (!/^application\/json(?:;|$)/i.test(String(req.headers['content-type'] || ''))) throw new Error('Invalid');
        const chunks = []; let length = 0;
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 2048) { req.resume(); throw new Error('Too large'); }
          chunks.push(chunk);
        }
        const events = parseExperienceBatch(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        if (!events) throw new Error('Invalid');
        let accepted = 0;
        for (const value of events) {
          if (metrics.experience(value)) {
            accepted++;
            logger({ ...value, event: 'experience', stage: value.event, source: 'ink-runtime-unverified-device', requestId });
          }
        }
        json(202, { accepted }); return;
      } catch {
        metrics.rejectedExperience(); json(400, { code: 'INVALID_METRICS' }); return;
      }
    }
    if (req.method !== 'POST' || req.url !== '/v1/speech') { json(404, { code: 'NOT_FOUND', error: '接口不存在。' }); return; }
    if (settings.clientToken && !sameToken(req.headers['x-study-token'], settings.clientToken)) {
      json(401, { code: 'UNAUTHORIZED', error: '访问令牌无效。' }); return;
    }
    const peer = req.socket.remoteAddress || 'unknown';
    const forwarded = req.headers['x-real-ip'];
    const ip = settings.trustLocalProxy && LOOPBACK.has(peer) && typeof forwarded === 'string' && isIP(forwarded)
      ? forwarded : peer;
    const now = Date.now();
    for (const [key, entry] of rates) if (entry.until <= now) rates.delete(key);
    const rate = rates.get(ip) || { count: 0, until: now + 60000 };
    if (rate.count >= requestsPerMinute || (!rates.has(ip) && rates.size >= 4096) ||
        (inflight.get(ip) || 0) >= maxHttpPerIp || activeHttp >= maxHttpActive) {
      res.setHeader('Retry-After', '3');
      json(429, { code: 'RATE_LIMITED', error: '请求较多，请稍后重试。' }); return;
    }
    rate.count++;
    rates.set(ip, rate);
    inflight.set(ip, (inflight.get(ip) || 0) + 1);
    activeHttp++;
    cacheStatus = 'miss';
    try {
      if (!settings.apiKey) throw new ServiceError(503, 'SPEECH_UNCONFIGURED', '发音服务暂不可用，请稍后重试。', 3);
      if (!/^application\/json(?:;|$)/i.test(String(req.headers['content-type'] || ''))) throw badCard();
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 4096) { req.resume(); throw new ServiceError(413, 'BODY_TOO_LARGE', '请求过大。'); }
        chunks.push(chunk);
      }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw badCard(); }
      const word = await trustedWord(input, dictionary);
      const key = cacheIdentity(word, settings, validationVersion);
      let bytes = await cache.get(key, validationVersion);
      cacheStatus = bytes ? 'hit' : queue.has(key) ? 'shared' : 'miss';
      if (!bytes) bytes = await queue.run(key, ip, async (signal) => {
        const saved = await cache.get(key, validationVersion);
        if (saved) return saved;
        if (!(await cache.reserveDaily(dailyPreparations))) {
          throw new ServiceError(429, 'DAILY_BUDGET', '今天的发音准备较多，请稍后再试。', 3600);
        }
        if (signal.aborted) throw new ServiceError(503, 'SPEECH_STOPPING', '发音服务正在更新，请稍后重试。', 3);
        const result = await speech.synthesize(word.text, signal, word.card);
        if (signal.aborted) throw new ServiceError(504, 'SPEECH_TIMEOUT', '发音准备超时，请重试。', 2);
        const wav = readPcmWav(result);
        if (wav.pcm.length / wav.blockAlign / wav.sampleRate > japaneseDurationLimit(word.text)) {
          throw new ServiceError(502, 'SPEECH_INVALID', '发音内容未通过核验，请重试。');
        }
        await cache.put(key, validationVersion, result);
        return result;
      });
      if (!res.destroyed) {
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': bytes.length,
          'X-Speech-Validation': String(validationVersion), 'X-Speech-Cache': cacheStatus });
        res.end(Buffer.from(bytes));
      }
    } catch (error) {
      failure = classifySpeechFailure(error);
      const status = error instanceof ServiceError ? error.status : 502;
      const code = error instanceof ServiceError ? error.code : 'SPEECH_PREPARATION_FAILED';
      if (error.retryAfter) res.setHeader('Retry-After', String(error.retryAfter));
      json(status, { code, error: error instanceof ServiceError ? error.message : '发音准备未完成，请重试。', requestId });
      // No source words, raw upstream messages, credentials or signed URLs.
    } finally {
      activeHttp--;
      const remaining = (inflight.get(ip) || 1) - 1;
      if (remaining) inflight.set(ip, remaining); else inflight.delete(ip);
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.timeout = 60000;
  server.maxConnections = maxHttpActive;
  server.on('close', () => queue.close());
  server.stopPreparation = () => queue.close();
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { openDictionaryStore } = await import('../dictionary-service/store.mjs');
  const dictionary = await openDictionaryStore();
  const settings = {
    apiKey: process.env.DASHSCOPE_API_KEY || '', region: process.env.DASHSCOPE_REGION || 'cn',
    apiHost: process.env.DASHSCOPE_API_HOST || '',
    model: process.env.TTS_MODEL || 'qwen3-tts-flash', voice: process.env.TTS_VOICE || 'Cherry',
    clientToken: process.env.SPEECH_CLIENT_TOKEN || '', corsOrigin: process.env.CORS_ORIGIN || '*',
    monitorToken: process.env.SPEECH_MONITOR_TOKEN || '',
    trustLocalProxy: process.env.TRUST_LOCAL_PROXY === '1',
    cacheDirectory: process.env.SPEECH_CACHE_DIR || './var/verified-speech',
  };
  const integer = (name, fallback, min, max) => {
    const value = process.env[name] === undefined ? fallback : Number(process.env[name]);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
    return value;
  };
  Object.assign(settings, {
    concurrency: integer('SPEECH_CONCURRENCY', 2, 1, 8),
    maxQueued: integer('SPEECH_MAX_QUEUED', 32, 0, 256),
    maxPerOwner: integer('SPEECH_MAX_PER_IP', 4, 1, 32),
    requestsPerMinute: integer('SPEECH_REQUESTS_PER_MINUTE', 120, 1, 1200),
    dailyPreparations: integer('SPEECH_DAILY_PREPARATIONS', 1000, 1, 100000),
    queueTimeoutMs: integer('SPEECH_QUEUE_TIMEOUT_MS', 12000, 100, 20000),
    jobTimeoutMs: integer('SPEECH_JOB_TIMEOUT_MS', 30000, 1000, 45000),
    timeoutMs: integer('SPEECH_JOB_TIMEOUT_MS', 30000, 1000, 45000),
    requestTimeoutMs: integer('SPEECH_REQUEST_TIMEOUT_MS', 15000, 1000, 30000),
    cacheMaxEntries: integer('SPEECH_CACHE_MAX_ENTRIES', 5000, 1, 100000),
    cacheMaxBytes: integer('SPEECH_CACHE_MAX_BYTES', 256 * 1024 * 1024, 1024, 2 * 1024 * 1024 * 1024),
  });
  const server = await createVerifiedSpeechServer(settings, { dictionary });
  server.listen(Number(process.env.SPEECH_PORT || 18790), process.env.SPEECH_HOST || '127.0.0.1', () => {
    console.info(JSON.stringify({ event: 'ready', service: 'aiui-verified-speech', port: server.address().port,
      configured: Boolean(settings.apiKey), validationVersion: SPEECH_VALIDATION_VERSION }));
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
    server.stopPreparation();
    server.close(() => process.exit(0));
  });
}

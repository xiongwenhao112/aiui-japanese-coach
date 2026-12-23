import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { openDictionaryStore } from './store.mjs';
import { openGlossary, feedbackCategories } from './glossary.mjs';

export function createDictionaryServer(dictionary, settings = {}) {
  const rates = new Map();
  let active = 0;
  const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const json = (status, body) => { if (!res.destroyed) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); } };
    const info = { ...dictionary.info, licenseUrl: 'https://www.edrdg.org/edrdg/licence.html',
      source: 'EDRDG JMdict', sourceUrl: 'https://www.edrdg.org/wiki/JMdict-EDICT_Dictionary_Project.html' };
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method === 'GET' && req.url === '/health') { json(200, { ok: true, service: 'aiui-japanese-dictionary', edition: info.edition, entries: info.entries }); return; }
    if (req.method === 'GET' && ['/v1/info', '/'].includes(req.url)) { json(200, { service: '日语学习助手 · 完整在线词典', apiVersion: 1, dictionary: info }); return; }
    if (req.method !== 'POST' || !['/v1/lookup', '/v1/feedback'].includes(req.url)) { json(404, { error: '接口不存在。' }); return; }
    // The process only listens on loopback. Nginx overwrites X-Real-IP.
    const peer = req.socket.remoteAddress || '';
    const ip = settings.trustLocalProxy && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)
      ? String(req.headers['x-real-ip'] || peer) : peer;
    const now = Date.now();
    for (const [key, rate] of rates) if (rate.until <= now) rates.delete(key);
    const rate = rates.get(ip) || { count: 0, until: now + 60000 };
    if (rate.count >= (settings.requestsPerMinute || 120) || rates.size > 4096 || active >= 8) {
      res.setHeader('Retry-After', '5'); json(429, { error: '请求较多，请稍后重试。' }); return;
    }
    rate.count++; rates.set(ip, rate);
    let queries; let payload;
    try {
      if (!String(req.headers['content-type'] || '').includes('application/json')) throw Error();
      const chunks = []; let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 24576) { json(413, { error: '请求过大。' }); req.resume(); return; }
        chunks.push(chunk);
      }
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (req.url === '/v1/feedback') {
        if (!settings.glossary || !payload || Object.keys(payload).some((key) => !['candidateKey', 'reading', 'edition', 'category'].includes(key)) ||
          typeof payload.candidateKey !== 'string' || payload.candidateKey.length > 80 || !/^\d+:\d+:\d+$/.test(payload.candidateKey) || typeof payload.reading !== 'string' || payload.reading.length > 160 ||
          typeof payload.edition !== 'string' || !feedbackCategories.includes(payload.category)) throw Error();
        queries = [];
      } else {
        queries = payload.queries;
        if (!Array.isArray(queries) || queries.length > 32) throw Error();
      }
      const ids = new Set();
      for (const query of queries) {
        if (!query || typeof query.id !== 'string' || !query.id || query.id.length > 16 || ids.has(query.id) ||
          typeof query.japanese !== 'string' || !query.japanese.trim() || query.japanese.length > 80 ||
          typeof query.reading !== 'string' || query.reading.length > 80 ||
          !Number.isInteger(query.limit) || query.limit < 1 || query.limit > 64) throw Error();
        ids.add(query.id);
      }
    } catch { json(400, { error: '请提交有效的批量查询。' }); return; }
    active++;
    const started = Date.now();
    try {
      if (req.url === '/v1/feedback') {
        if (payload.edition !== info.edition) { json(409, { error: '词条已更新，请重新拍照后反馈。' }); return; }
        const candidate = await dictionary.resolveIdentity?.(payload.candidateKey, payload.reading);
        if (!candidate) { json(422, { error: '词条身份尚未确认。' }); return; }
        const receipt = await settings.glossary.feedback({ ...candidate, candidateKey: candidate.key, edition: info.edition }, payload.category);
        json(202, receipt);
        console.info(JSON.stringify({ event: 'feedback', status: 'pending', category: payload.category, elapsedMs: Date.now() - started }));
        return;
      }
      const snapshot = await settings.glossary?.read();
      const results = await Promise.all(queries.map(async (query) => {
        const candidates = await dictionary.lookup(query.japanese, query.reading, query.limit);
        return { id: query.id, candidates: settings.glossary ? await settings.glossary.decorate(candidates, info.edition, snapshot) : candidates };
      }));
      json(200, { apiVersion: 1, dictionary: info, ...(snapshot ? { glossaryVersion: String(snapshot.revision) } : {}), results });
      console.info(JSON.stringify({ event: 'lookup', queries: queries.length, elapsedMs: Date.now() - started }));
    } catch { json(503, { error: '词典服务暂不可用，请稍后重试。' }); }
    finally { active--; }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  server.timeout = 15000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dictionary = await openDictionaryStore();
  const glossary = process.env.GLOSSARY_DIR ? await openGlossary(process.env.GLOSSARY_DIR) : undefined;
  const server = createDictionaryServer(dictionary, { glossary, trustLocalProxy: process.env.TRUST_LOCAL_PROXY === '1' });
  server.listen(Number(process.env.PORT || 18789), process.env.HOST || '127.0.0.1', () => {
    console.log(JSON.stringify({ event: 'ready', edition: dictionary.info.edition, entries: dictionary.info.entries, port: server.address().port }));
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));
}

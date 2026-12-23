import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { synthesizeJapanese, validateText } from './provider.mjs';

function equal(a, b) {
  const left = Buffer.from(a || '');
  const right = Buffer.from(b || '');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createSpeechServer(settings, synthesize = synthesizeJapanese) {
  const cache = new Map();
  const pending = new Map();
  const rates = new Map();
  let active = 0;
  return createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', settings.corsOrigin || '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Study-Token');
    res.setHeader('Cache-Control', 'no-store');
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method === 'GET' && req.url === '/health') { json(200, { ok: true, speechConfigured: Boolean(settings.apiKey) }); return; }
    if (req.method !== 'POST' || req.url !== '/api/speech') { json(404, { error: '接口不存在。' }); return; }
    if (settings.clientToken && !equal(req.headers['x-study-token'], settings.clientToken)) { json(401, { error: '访问令牌无效。' }); return; }
    const now = Date.now();
    const ip = req.socket.remoteAddress || 'local';
    for (const [key, rate] of rates) if (rate.until <= now) rates.delete(key);
    const rate = rates.get(ip) || { count: 0, until: now + 60000 };
    if (rate.count >= 20 || rates.size > 1024) { json(429, { error: '请求较多，请稍后再试。' }); return; }
    rate.count += 1;
    rates.set(ip, rate);
    if (!settings.apiKey) { json(503, { error: '语音服务尚未配置。' }); return; }
    let text;
    try {
      if (!String(req.headers['content-type'] || '').includes('application/json')) throw new Error('需要JSON请求。');
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024) { json(413, { error: '请求过大。' }); return; }
        chunks.push(chunk);
      }
      text = validateText(JSON.parse(Buffer.concat(chunks).toString('utf8')).text);
    } catch { json(400, { error: '请提交有效的假名或三段学习讲解。' }); return; }
    try {
      let bytes = cache.get(text);
      if (!bytes) {
        let operation = pending.get(text);
        if (!operation) {
          if (active >= 2) { json(429, { error: '语音服务忙，请稍后再试。' }); return; }
          active += 1;
          operation = Promise.resolve().then(() => synthesize(text, settings)).then((data) => {
            if (cache.size >= 64) cache.delete(cache.keys().next().value);
            cache.set(text, data);
            return data;
          }).finally(() => { active -= 1; pending.delete(text); });
          pending.set(text, operation);
        }
        bytes = await operation;
      }
      if (!res.destroyed) { res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': bytes.length }); res.end(bytes); }
    } catch {
      if (!res.destroyed) json(502, { error: '日语示范音暂不可用，请稍后重试。' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.HOST || '127.0.0.1';
  const settings = {
    apiKey: process.env.DASHSCOPE_API_KEY || '', region: process.env.DASHSCOPE_REGION || 'cn',
    apiHost: process.env.DASHSCOPE_API_HOST || '',
    model: process.env.TTS_MODEL || 'qwen3-tts-flash', voice: process.env.TTS_VOICE || 'Cherry',
    clientToken: process.env.SPEECH_CLIENT_TOKEN || '', corsOrigin: process.env.CORS_ORIGIN || '*',
  };
  if (!['127.0.0.1', '::1', 'localhost'].includes(host) && !settings.clientToken) {
    throw new Error('对外监听前需要设置 SPEECH_CLIENT_TOKEN。');
  }
  const server = createSpeechServer(settings);
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.listen(Number(process.env.PORT || 8787), host, () => {
    console.log(`日语示范音服务：http://${host}:${process.env.PORT || 8787}`);
    console.log(settings.apiKey ? '已配置语音服务。' : '尚未配置 DASHSCOPE_API_KEY，/api/speech 将返回 503。');
  });
}

import { joinPcmWavs } from './wav.mjs';
import { setTimeout as sleep } from 'node:timers/promises';

import { validateText, speechSegments, speechEndpoint } from '../modules/speech-protocol.js';
export { validateText, speechSegments, speechEndpoint };
const caches = new WeakMap();

async function synthesizeSegment(segment, settings, request, beforeRequest) {
  let response;
  for (let attempt = 0; attempt < 3; attempt++) {
    await beforeRequest();
    response = await request(speechEndpoint(settings), {
      method: 'POST',
      headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: settings.model || 'qwen3-tts-flash',
        input: { text: segment.text, voice: settings.voice || 'Cherry', language_type: segment.language } }),
      signal: AbortSignal.timeout(15000),
    });
    if (response.status !== 429) break;
    const retryAfter = Number(response.headers.get('retry-after')) * 1000;
    await response.body?.cancel();
    if (attempt === 2 || retryAfter > 10000) throw new Error('语音请求较多，请稍后重试。');
    await (settings.pause || sleep)(Math.max(1000 * 2 ** attempt, Number.isFinite(retryAfter) ? retryAfter : 0));
  }
  if (!response.ok) throw new Error('日语语音生成失败。');
  const result = await response.json();
  const url = new URL(result.output?.audio?.url || 'about:blank');
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.endsWith('.aliyuncs.com') || url.username || url.password) {
    throw new Error('语音服务未返回有效音频。');
  }
  // Official examples can return an HTTP OSS signed URL; always fetch it over TLS.
  url.protocol = 'https:';
  const audio = await request(url.href, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!audio.ok) throw new Error('示范音下载失败。');
  const declaredSize = Number(audio.headers.get('content-length'));
  if (declaredSize > 2 * 1024 * 1024) throw new Error('音频数据超过上限。');
  const chunks = [];
  let size = 0;
  for await (const chunk of audio.body) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new Error('音频数据超过上限。');
    chunks.push(chunk);
  }
  if (size < 12) throw new Error('音频数据为空。');
  const data = Buffer.concat(chunks);
  return joinPcmWavs([data], 0);
}

export async function synthesizeJapanese(text, settings, request = fetch) {
  const segments = speechSegments(text);
  if (!settings.apiKey) throw new Error('语音服务尚未配置。');
  let cache = caches.get(settings);
  if (!cache) { cache = { done: new Map(), pending: new Map(), nextRequestAt: 0 }; caches.set(settings, cache); }
  const beforeRequest = async () => {
    const interval = settings.requestIntervalMs ?? 400;
    const now = Date.now();
    const start = Math.max(now, cache.nextRequestAt);
    cache.nextRequestAt = start + interval;
    if (start > now) await (settings.pause || sleep)(start - now);
  };
  const getClip = async (segment) => {
    const key = JSON.stringify([settings.region, settings.apiHost, settings.model, settings.voice, segment.language, segment.text]);
    if (cache.done.has(key)) return cache.done.get(key);
    let operation = cache.pending.get(key);
    if (!operation) {
      operation = synthesizeSegment(segment, settings, request, beforeRequest).then((bytes) => {
        if (cache.done.size >= 128) cache.done.delete(cache.done.keys().next().value);
        cache.done.set(key, bytes);
        return bytes;
      }).finally(() => cache.pending.delete(key));
      cache.pending.set(key, operation);
    }
    return operation;
  };
  const clips = [];
  let next = 0;
  let failure;
  // Two provider calls at a time, retaining the original label/value order.
  await Promise.all(Array.from({ length: Math.min(2, segments.length) }, async () => {
    while (!failure && next < segments.length) {
      const index = next++;
      try { clips[index] = await getClip(segments[index]); } catch (error) { failure = error; }
    }
  }));
  if (failure) throw failure;
  return clips.length === 1 ? clips[0] : joinPcmWavs(clips);
}

import { speechEndpoint, speechSegments, synthesisRequest, japaneseDurationLimit,
  speechVerificationEndpoint, speechVerificationRequest } from './speech-protocol.js';
import { joinPcmWavs, readPcmWav, MAX_AUDIO_BYTES } from './wav.js';
import { SPEECH_VALIDATION_VERSION, expectedSpeechTexts, validateSpeechTranscript,
  speechTranscript, sameDictionaryPronunciation } from './speech-validation.js';

class SpeechError extends Error {}
function aborted() { const error = new Error('操作已取消'); error.name = 'AbortError'; return error; }
function active(signal) { if (signal.aborted) throw aborted(); }
function reason(error) {
  const message = `${error?.name || ''} ${error?.message || ''}`;
  if (/timeout|timed out|超时/i.test(message)) return 'timeout';
  if (/ssl|tls|certificate|handshake|证书/i.test(message)) return 'tls';
  if (/dns|resolve|host not found|ENOTFOUND/i.test(message)) return 'dns';
  if (/SyntaxError|JSON/i.test(message)) return 'json';
  if (/not a function|unsupported|not supported/i.test(message)) return 'unsupported';
  return 'request';
}

async function closeBody(response) {
  if (response?.body && !response.bodyUsed && typeof response.body.cancel === 'function') {
    try { await response.body.cancel(); } catch { /* Already consumed or closed. */ }
  }
}

function pause(milliseconds, signal) {
  active(signal);
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', cancel); };
    const cancel = () => { cleanup(); reject(aborted()); };
    const timer = setTimeout(() => { cleanup(); resolve(); }, milliseconds);
    signal.addEventListener('abort', cancel);
  });
}

function normalizedClip(segment, bytes) {
  const audio = readPcmWav(bytes);
  if (segment.language === 'Japanese' &&
      audio.pcm.length / audio.blockAlign / audio.sampleRate > japaneseDurationLimit(segment.text)) {
    const error = new SpeechError('日语发音异常偏长，请重试。');
    error.code = 'JAPANESE_TOO_LONG';
    throw error;
  }
  return joinPcmWavs([bytes], 0);
}

export function createBailianSpeech(settings, request = (...args) => fetch(...args), pronunciationClips = {}, dictionary) {
  const clips = new Map();
  // Keep unfinished stages briefly so an ASR/network retry does not bill TTS
  // again. These bytes are never playable until all checks have succeeded.
  const partials = new Map();
  const retainPartial = (key, state) => {
    for (const [item, value] of partials) if (value.expires <= Date.now()) partials.delete(item);
    partials.delete(key);
    partials.set(key, state);
    let bytes = 0;
    for (const value of partials.values()) bytes += value.bytes?.byteLength || 0;
    while (partials.size > 24 || bytes > 8 * 1024 * 1024) {
      const oldest = partials.keys().next().value;
      bytes -= partials.get(oldest).bytes?.byteLength || 0;
      partials.delete(oldest);
    }
  };
  let nextRequestAt = 0;
  const clipIdentity = (segment, card) => {
    const payload = synthesisRequest(segment, settings, card);
    const bundled = pronunciationClips[`${segment.language}:${segment.text}`] ||
      (segment.language === 'Japanese' && pronunciationClips[segment.text]);
    const key = JSON.stringify([SPEECH_VALIDATION_VERSION, bundled ? 'bundled' : 'online',
      settings.apiHost, settings.region, payload,
      segment.language === 'Japanese' ? [expectedSpeechTexts(segment.text, card), card?.dictionaryCandidate || ''] : []]);
    return { bundled, key };
  };

  async function responseOnce(url, options, signal, consume, kind) {
    active(signal);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener('abort', cancel);
    let expired = false;
    let result;
    let stage = `${kind}1`;
    const started = Date.now();
    const timeout = settings.requestTimeoutMs ?? 30000;
    const timer = setTimeout(() => { expired = true; controller.abort(); }, timeout);
    let rejectAbort;
    const abortedRequest = new Promise((_, reject) => { rejectAbort = () => reject(aborted()); });
    controller.signal.addEventListener('abort', rejectAbort);
    try {
      const value = await Promise.race([abortedRequest, (async () => {
        result = await request(url, { ...options, signal: controller.signal, timeout });
        if (controller.signal.aborted) { await closeBody(result); throw aborted(); }
        active(controller.signal);
        active(signal);
        stage = `${kind}2`;
        return consume(result);
      })()]);
      console.info('[AIUI speech network]', JSON.stringify({ stage, elapsedMs: Date.now() - started,
        transport: request.transport || 'fetch', status: Number(result?.status) || 0 }));
      return value;
    } catch (error) {
      active(signal);
      // Never print raw errMsg, headers, request bodies or signed OSS URLs.
      console.warn('[AIUI speech network]', JSON.stringify({ stage,
        transport: request.transport || 'fetch', status: Number(result?.status) || 0,
        elapsedMs: Date.now() - started, reason: expired ? 'timeout' : reason(error) }));
      if (expired || reason(error) === 'timeout') {
        throw Object.assign(new SpeechError(`语音请求超时（${stage}），请重试。`), { retryable: true });
      }
      if (error instanceof SpeechError) {
        if (Number(result?.status) >= 500) error.retryable = true;
        throw error;
      }
      const descriptions = {
        S1: '百炼连接失败', S2: '百炼响应解析失败',
        A1: '发音音频下载失败', A2: '发音音频读取失败',
        V1: '发音内容核验连接失败', V2: '发音内容核验解析失败',
      };
      throw Object.assign(new SpeechError(`${descriptions[stage]}（${stage}），请检查手机网络后重试。`),
        { retryable: stage.endsWith('1') && reason(error) !== 'unsupported' });
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', cancel);
      controller.signal.removeEventListener('abort', rejectAbort);
      await closeBody(result);
    }
  }

  async function response(url, options, signal, consume, kind) {
    try { return await responseOnce(url, options, signal, consume, kind); }
    catch (error) {
      active(signal);
      if (!settings.retryNetworkErrors || !error.retryable) throw error;
      // A single transparent retry stays inside the overall job deadline.
      // Authentication, malformed content and pronunciation mismatches do not
      // enter this network-recovery path.
      console.info('[AIUI speech retry]', JSON.stringify({ stage: kind, retry: 1 }));
      await pause(150, signal);
      return responseOnce(url, options, signal, consume, kind);
    }
  }

  async function verifyJapanese(url, signal, segment, card) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await response(speechVerificationEndpoint(settings), {
        method: 'POST', headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': 'application/json' },
        // Reuse the provider's own audio URL: no microphone or photo is uploaded,
        // no reference text/hotword prompt biases the independent transcription.
        body: JSON.stringify(speechVerificationRequest(url)),
      }, signal, async (res) => {
        if (res.status === 429) {
          const delay = Number(res.headers.get('Retry-After')) * 1000;
          return { retry: true, delay: Number.isFinite(delay) ? delay : 0 };
        }
        if (res.status === 401 || res.status === 403) throw new SpeechError('发音核验权限无效（V2），请检查百炼语音识别权限。');
        if (!res.ok) throw new SpeechError(`发音核验失败（V2，HTTP ${res.status}），请重试。`);
        const body = await res.json();
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SpeechError('发音核验响应异常（V2），请重试。');
        return { body };
      }, 'V');
      active(signal);
      if (!result.retry) {
        try { validateSpeechTranscript(result.body, expectedSpeechTexts(segment.text, card)); }
        catch (error) {
          if (error?.code !== 'JAPANESE_CONTENT_MISMATCH' || !dictionary?.lookup ||
              card?.dictionaryStatus !== 'matched' || !card.dictionaryCandidate) throw error;
          const transcript = speechTranscript(result.body);
          if (!transcript || transcript.length > 80) throw error;
          // ASR can write a legitimate alternative (生もの / 生物). Accept it
          // only through the same dictionary entry AND sense, with the same
          // reading or a mora-preserving long-mark spelling. The returned form
          // must also match the complete transcript; no fuzzy/homophone fallback.
          let cancel;
          const abortedLookup = new Promise((_, reject) => { cancel = () => reject(aborted()); });
          signal.addEventListener('abort', cancel);
          try {
            const candidates = await Promise.race([abortedLookup, dictionary.lookup(transcript, segment.text, 64)]);
            active(signal);
            if (!candidates.some((candidate) => sameDictionaryPronunciation(candidate, card, segment.text, transcript))) throw error;
          } finally { signal.removeEventListener('abort', cancel); }
        }
        return;
      }
      if (attempt === 2 || result.delay > 10000) throw new SpeechError('发音核验请求较多，请稍后重试。');
      await pause(Math.max(1000 * 2 ** attempt, result.delay), signal);
    }
  }

  async function clip(segment, signal, card, regeneration = 0) {
    const { key } = clipIdentity(segment, card);
    let state = partials.get(key);
    if (!state || state.expires <= Date.now()) {
      state = { expires: Date.now() + 10 * 60000, regeneration };
      retainPartial(key, state);
    }
    const current = () => { active(signal); if (partials.get(key) === state) retainPartial(key, state); };
    let result;
    const payload = synthesisRequest(segment, settings, card, state.regeneration);
    if (!state.url) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const now = Date.now();
      const start = Math.max(now, nextRequestAt);
      nextRequestAt = start + (settings.requestIntervalMs ?? 400);
      if (start > now) await pause(start - now, signal);
      active(signal);
      result = await response(speechEndpoint(settings), {
        method: 'POST', headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }, signal, async (res) => {
        if (res.status === 429) {
          const delay = Number(res.headers.get('Retry-After')) * 1000;
          await closeBody(res);
          return { retry: true, delay: Number.isFinite(delay) ? delay : 0 };
        }
        if (res.status === 401 || res.status === 403) throw new SpeechError('百炼语音密钥或模型权限无效，请检查配置。');
        if (!res.ok) throw new SpeechError(`百炼语音合成失败（HTTP ${res.status}），请重试。`);
        const data = await res.json();
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SpeechError('百炼响应格式异常（S2），请重试。');
        return data;
      }, 'S');
      if (!result.retry) break;
      if (attempt === 2 || result.delay > 10000) throw new SpeechError('语音请求较多，请稍后重试。');
      await pause(Math.max(1000 * 2 ** attempt, result.delay), signal);
    }
    let url;
    try { url = new URL(result.output?.audio?.url || 'about:blank'); } catch { /* Rejected below. */ }
    if (!url || !['http:', 'https:'].includes(url.protocol) || !url.hostname.endsWith('.aliyuncs.com') || url.username || url.password) {
      throw new SpeechError('百炼未返回有效音频，请重试。');
    }
    url.protocol = 'https:';
    active(signal);
    state.url = url.href;
    current();
    }
    const download = async () => {
    if (state.bytes) return state.bytes;
    // Only synthesis and verification carry credentials, never the audio URL.
    const bytes = await response(state.url, { method: 'GET', redirect: 'error' }, signal, async (res) => {
      if ([403, 404, 410].includes(res.status) && partials.get(key) === state) partials.delete(key);
      if (!res.ok) throw new SpeechError('示范音下载失败，请重试。');
      if (Number(res.headers.get('Content-Length')) > MAX_AUDIO_BYTES) throw new SpeechError('音频数据超过上限。');
      const buffer = await res.arrayBuffer();
      active(signal);
      const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
      if (!bytes.length || bytes.length > MAX_AUDIO_BYTES) throw new SpeechError('示范音大小异常，请重试。');
      return bytes;
    }, 'A');
    active(signal);
    try { state.bytes = normalizedClip(segment, bytes); }
    catch (error) {
      // Malformed content must not repeatedly download the same bad URL.
      if (partials.get(key) === state) partials.delete(key);
      throw error;
    }
    current();
    return state.bytes;
    };
    const verify = async () => {
      if (state.verified || segment.language !== 'Japanese') return;
      await verifyJapanese(state.url, signal, segment, card);
      active(signal);
      state.verified = true;
      current();
    };
    try {
      // Server-side HTTPS can overlap these independent stages. The glasses
      // direct mode retains its conservative serial transport by default.
      if (settings.parallelVerification) await Promise.all([download(), verify()]);
      else { await download(); await verify(); }
      active(signal);
      if (partials.get(key) === state) partials.delete(key);
      return state.bytes;
    } catch (error) {
      if (['JAPANESE_TOO_LONG', 'JAPANESE_CONTENT_MISMATCH'].includes(error?.code) &&
          partials.get(key) === state) partials.delete(key);
      throw error;
    }
  }

  return {
    clear() { clips.clear(); partials.clear(); },
    canPrepareLocally(text, card) {
      return speechSegments(text).every((segment) => {
        const { bundled, key } = clipIdentity(segment, card);
        return Boolean(bundled) || clips.has(key);
      });
    },
    async synthesize(text, parentSignal, card) {
      const segments = speechSegments(text);
      const controller = new AbortController();
      const signal = controller.signal;
      const cancel = () => controller.abort();
      parentSignal?.addEventListener('abort', cancel);
      if (parentSignal?.aborted) cancel();
      let expired = false;
      const timer = setTimeout(() => { expired = true; cancel(); }, settings.timeoutMs ?? 90000);
      // Pending requests belong to this operation, so cancelling one card
      // cannot poison a new card's pending/cache state.
      const pending = new Map();
      const getClip = (segment) => {
        active(signal);
        const { bundled, key } = clipIdentity(segment, card);
        if (clips.has(key)) return Promise.resolve(clips.get(key));
        if (!pending.has(key)) pending.set(key, (async () => {
          if (bundled) {
            const bytes = typeof bundled.arrayBuffer === 'function' ? await bundled.arrayBuffer() : bundled;
            active(signal);
            return normalizedClip(segment, bytes);
          }
          if (!settings.apiKey?.trim()) throw new SpeechError('请先填写语音密钥并重新构建安装包。');
          try { return await clip(segment, signal, card); }
          catch (error) {
            if (!['JAPANESE_TOO_LONG', 'JAPANESE_CONTENT_MISMATCH'].includes(error?.code)) throw error;
            active(signal);
            console.warn('[AIUI speech validation]', JSON.stringify({ rejected: error.code, retry: 1 }));
            // Reject the complete clip, never truncate or speed up a sentence.
            // A regenerated clip must pass the same independent check.
            return clip(segment, signal, card, 1);
          }
        })().then((bytes) => {
          active(signal);
          if (clips.size >= 64) clips.delete(clips.keys().next().value);
          clips.set(key, bytes);
          return bytes;
        }));
        return pending.get(key);
      };
      try {
        active(signal);
        const parts = [];
        // The physical device proxies HTTPS through the paired phone. Keep one
        // complete request/clip active at a time on that bridge.
        for (const segment of segments) parts.push(await getClip(segment));
        active(signal);
        return joinPcmWavs(parts);
      } catch (error) {
        cancel();
        if (expired) throw new SpeechError('示范音生成超时，请重试。');
        throw error;
      } finally {
        clearTimeout(timer); parentSignal?.removeEventListener('abort', cancel);
      }
    },
  };
}

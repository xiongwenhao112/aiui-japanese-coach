import { SPEECH_VALIDATION_VERSION } from './speech-validation.js';
import { japaneseDurationLimit } from './speech-protocol.js';
import { readPcmWav, joinPcmWavs, MAX_AUDIO_BYTES } from './wav.js';
import { boundedPreparation } from './preparation.js';

// Device transport is wx.request; no streaming reader or browser audio API.
export function createRemoteSpeech(settings, request) {
  const endpoint = new URL(settings.endpoint);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('请配置有效的 HTTPS 发音服务地址。');
  }
  return {
    async synthesize(text, parentSignal, card) {
      if (typeof text !== 'string' || text.length > 80 || !/^[ぁ-ゖー・ ]+$/.test(text) || !/[ぁ-ゖ]/.test(text)) {
        throw new Error('词条读音尚未确认。');
      }
      return boundedPreparation(async (signal) => {
        const started = Date.now();
        const traceId = settings.getTraceId?.();
        let response;
        try {
          response = await request(endpoint.href, {
            method: 'POST', responseType: 'arraybuffer', timeout: settings.timeoutMs || 25000,
            headers: { 'Content-Type': 'application/json',
              ...(/^[a-z0-9-]{1,64}$/.test(traceId || '') ? { 'X-Experience-Trace': traceId } : {}),
              ...(settings.token ? { 'X-Study-Token': settings.token } : {}) },
            body: JSON.stringify({ text, card: {
              japanese: card?.japanese || text, hiragana: text,
              dictionaryStatus: card?.dictionaryStatus || 'ai',
              dictionaryCandidate: card?.dictionaryCandidate || '',
            } }), signal,
          });
          if (response.status === 429) throw new Error('发音服务繁忙，请稍后点选重试。');
          if (response.status === 401 || response.status === 403) throw new Error('发音服务配置已失效，请更新应用。');
          if (response.status === 409 || response.status === 422) {
            throw Object.assign(new Error('词条需要重新核对，点选重试。'), { code: 'WORD_MISMATCH' });
          }
          if (!response.ok) throw new Error('发音暂未准备成功，点选重试。');
          if (response.headers.get('X-Speech-Validation') !== String(SPEECH_VALIDATION_VERSION)) {
            throw new Error('发音核验版本不匹配，请更新应用。');
          }
          if (!/^audio\/(?:wav|x-wav)(?:;|$)/i.test(response.headers.get('Content-Type') || '') ||
              Number(response.headers.get('Content-Length')) > MAX_AUDIO_BYTES) throw new Error('发音数据格式异常，点选重试。');
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (!bytes.length || bytes.length > MAX_AUDIO_BYTES) throw new Error('发音数据不完整，点选重试。');
          const wav = readPcmWav(bytes);
          if (wav.pcm.length / wav.blockAlign / wav.sampleRate > japaneseDurationLimit(text)) {
            throw new Error('发音长度异常，点选重试。');
          }
          if (signal.aborted) throw Object.assign(new Error('操作已取消'), { name: 'AbortError' });
          console.info('[AIUI speech gateway]', JSON.stringify({
            stage: 'ready', elapsedMs: Date.now() - started,
            ...(/^[a-z0-9-]{1,64}$/.test(traceId || '') ? { traceId } : {}),
            ...(/^[a-zA-Z0-9-]{1,64}$/.test(response.headers.get('X-Request-Id') || '')
              ? { requestId: response.headers.get('X-Request-Id') } : {}),
            cache: ['hit', 'miss', 'shared'].includes(response.headers.get('X-Speech-Cache'))
              ? response.headers.get('X-Speech-Cache') : 'unknown',
          }));
          return joinPcmWavs([bytes], 0);
        } catch (error) {
          if (signal.aborted || error?.name === 'AbortError') throw error;
          // Do not surface fetch errMsg, URLs, headers or server response bodies.
          if (error instanceof Error && /^(发音|词条)/.test(error.message)) throw error;
          throw new Error('发音网络连接失败，点选重试。');
        }
      }, parentSignal, settings.timeoutMs || 25000, '发音准备超时，点选重试。');
    },
  };
}

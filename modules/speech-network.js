import { MAX_AUDIO_BYTES } from './wav.js';

function abortError() { const error = new Error('操作已取消'); error.name = 'AbortError'; return error; }
const getHeader = (headers, name) => {
  const key = Object.keys(headers || {}).find((item) => item.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key]) : null;
};

// These are small complete clips. Use the documented callback request API on
// device hosts, without depending on streamed Response/reader implementations.
export function createSpeechRequest(deviceApis) {
  if (typeof deviceApis?.request !== 'function') {
    const request = (url, options) => fetch(url, options);
    request.transport = 'fetch';
    return request;
  }
  const request = (url, options = {}) => new Promise((resolve, reject) => {
    const signal = options.signal;
    let task;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', cancel);
      if (error) reject(error); else resolve(value);
    };
    const stop = () => { try { task?.abort(); } catch { /* Already finished. */ } };
    const cancel = () => { finish(abortError()); stop(); };
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener('abort', cancel);
    const binary = options.responseType === 'arraybuffer' || options.method === 'GET';
    try {
      task = deviceApis.request({
        url, method: options.method || 'GET', header: options.headers || {},
        ...(options.body === undefined ? {} : { data: options.body }),
        responseType: binary ? 'arraybuffer' : 'text',
        ...(binary ? {} : { dataType: 'json' }),
        timeout: options.timeout || 30000,
        success(res) {
          const status = Number(res.statusCode);
          finish(null, {
            status, ok: status >= 200 && status < 300,
            headers: { get: (name) => getHeader(res.header, name) },
            async json() { return typeof res.data === 'string' ? JSON.parse(res.data) : res.data; },
            async arrayBuffer() {
              if (res.data instanceof ArrayBuffer) return res.data;
              if (ArrayBuffer.isView(res.data)) return res.data.buffer.slice(res.data.byteOffset, res.data.byteOffset + res.data.byteLength);
              throw new Error('语音二进制响应格式异常。');
            },
          });
        },
        fail(error) { finish(new Error(String(error?.errMsg || 'Device network request failed'))); },
      });
      // Reject oversized clips as soon as the documented header event arrives.
      if (binary && typeof task?.onHeadersReceived === 'function') task.onHeadersReceived((headers) => {
        if (Number(getHeader(headers, 'content-length')) > MAX_AUDIO_BYTES) {
          finish(new Error('语音音频超过大小限制。')); stop();
        }
      });
      if (signal?.aborted) cancel();
    } catch (error) { finish(error); stop(); }
  });
  request.transport = 'wx.request';
  console.info('[AIUI speech] direct network: wx.request');
  return request;
}

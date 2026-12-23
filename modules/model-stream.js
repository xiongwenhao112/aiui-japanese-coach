const MAX_OUTPUT_BYTES = 64 * 1024;
const stopped = Symbol('model-request-stopped');
const positive = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback;
const modelError = (code, message) => Object.assign(new Error(message), { code });
const cancellation = () => Object.assign(new Error('操作已取消'), { name: 'AbortError', code: 'MODEL_CANCELLED' });

// One model call, with a deadline owned by the caller rather than the host.
// The official stream is a polling reader, not a ReadableStream/async iterator.
// cancel() requests transport cleanup; it cannot guarantee remote inference stops.
export function createModelTextRequest(session, input, options = {}) {
  const timeoutMs = positive(options.timeoutMs, 45000);
  const pollMs = Math.min(250, Math.max(10, positive(options.pollIntervalMs, 20)));
  const maxBytes = Math.max(1, Math.min(MAX_OUTPUT_BYTES, Math.floor(positive(options.maxOutputBytes, MAX_OUTPUT_BYTES))));
  const now = options.now || (() => Date.now());
  const started = now();
  const signal = options.signal;
  let ended = false, stream, timer, pollTimer, wakePoll;
  let chars = 0, chunks = 0, bytes = 0, previousHighSurrogate = false;
  let parts = [];
  let resolveFinished, rejectFinished, stop;
  const finished = new Promise((resolve, reject) => { resolveFinished = resolve; rejectFinished = reject; });
  const stopPromise = new Promise(resolve => { stop = () => resolve(stopped); });
  const emit = (event, reason) => {
    try {
      options.onTiming?.({ event, elapsedMs: Math.max(0, Math.round(now() - started)), chars, chunks,
        ...(reason ? { reason } : {}) });
    } catch { /* Diagnostics must not change the model request result. */ }
  };
  const closeTransport = () => {
    try { stream?.cancel?.(); } catch { /* The stream may already be closed. */ }
    try { session?.destroy?.(); } catch { /* The session may already be destroyed. */ }
  };
  const cleanup = () => {
    if (timer !== undefined) clearTimeout(timer);
    if (pollTimer !== undefined) clearTimeout(pollTimer);
    timer = undefined; pollTimer = undefined;
    signal?.removeEventListener('abort', cancel);
    wakePoll?.(); wakePoll = undefined;
    stop();
  };
  const finish = (error, event, reason) => {
    if (ended) return;
    ended = true;
    cleanup();
    const failed = event !== 'completed';
    if (failed) closeTransport();
    emit(event, reason);
    if (failed) { parts = []; rejectFinished(error); }
    else { const text = parts.join(''); parts = []; resolveFinished(text); }
  };
  function cancel() { finish(cancellation(), 'fail', 'cancelled'); }
  const fail = (error) => finish(error || modelError('MODEL_REQUEST_FAILED', '识别失败，请重试。'), 'fail', error?.code === 'MODEL_OUTPUT_LIMIT' ? 'output-limit'
    : error?.code === 'MODEL_OUTPUT_FORMAT' ? 'invalid-output' : 'model-error');
  const append = (value) => {
    if (value === undefined || value === '') return false;
    if (typeof value !== 'string') throw modelError('MODEL_OUTPUT_FORMAT', '识别返回格式异常，请重试。');
    chars += value.length;
    chunks++;
    // Count UTF-8 in one pass, including a surrogate pair split across deltas.
    // A high surrogate provisionally costs three bytes; its matching low half
    // adds one, yielding the same four bytes as encoding the completed pair.
    if (value.length > maxBytes) throw modelError('MODEL_OUTPUT_LIMIT', '识别结果过多，请缩小取景范围分次拍摄。');
    for (let index = 0; index < value.length; index++) {
      const unit = value.charCodeAt(index);
      bytes += unit <= 0x7f ? 1 : unit <= 0x7ff ? 2
        : unit >= 0xdc00 && unit <= 0xdfff && previousHighSurrogate ? 1 : 3;
      previousHighSurrogate = unit >= 0xd800 && unit <= 0xdbff;
      if (bytes > maxBytes) throw modelError('MODEL_OUTPUT_LIMIT', '识别结果过多，请缩小取景范围分次拍摄。');
    }
    parts.push(value);
    if (chunks === 1) emit('first-content');
    return true;
  };
  const pollPause = () => new Promise(resolve => {
    wakePoll = resolve;
    pollTimer = setTimeout(() => { pollTimer = undefined; wakePoll = undefined; resolve(); }, pollMs);
  });
  const run = async () => {
    if (ended) return;
    try {
      if (typeof session?.promptStreaming === 'function') {
        stream = session.promptStreaming(input);
        if (ended) { closeTransport(); return; }
        if (typeof stream?.read !== 'function') throw modelError('MODEL_OUTPUT_FORMAT', '识别返回格式异常，请重试。');
        while (!ended) {
          const item = await Promise.race([
            Promise.resolve().then(() => ended ? stopped : stream.read()), stopPromise,
          ]);
          if (ended || item === stopped) return;
          if (!item || typeof item.done !== 'boolean') throw modelError('MODEL_OUTPUT_FORMAT', '识别返回格式异常，请重试。');
          const received = append(item.value);
          if (item.done) { finish(undefined, 'completed'); return; }
          if (!received) await pollPause();
        }
      } else {
        if (typeof session?.prompt !== 'function') throw modelError('MODEL_OUTPUT_FORMAT', '当前模型接口不可用，请重试。');
        const text = await Promise.race([
          Promise.resolve().then(() => ended ? stopped : session.prompt(input)), stopPromise,
        ]);
        if (ended || text === stopped) return;
        if (typeof text !== 'string') throw modelError('MODEL_OUTPUT_FORMAT', '识别返回格式异常，请重试。');
        append(text);
        finish(undefined, 'completed');
      }
    } catch (error) { fail(error); }
  };
  signal?.addEventListener('abort', cancel);
  if (signal?.aborted) cancel();
  else {
    timer = setTimeout(() => finish(modelError('MODEL_TIMEOUT', '识别时间较长，请重试。'), 'timeout', 'timeout'), timeoutMs);
    void run();
  }
  return { finished, cancel };
}

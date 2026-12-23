// Log-only diagnostics. This module never changes the response, retry policy or
// pronunciation validation. Every returned value comes from a fixed vocabulary;
// upstream messages, words, signed URLs, credentials and causes are never copied.
const codes = new Map([
  ['JAPANESE_CONTENT_MISMATCH', 'V2'],
  ['JAPANESE_TOO_LONG', 'A2'],
  ['SPEECH_VERIFICATION_FORMAT', 'V2'],
  ['SPEECH_INVALID', 'A2'],
  ['SPEECH_BUSY', 'queue'],
  ['SPEECH_QUEUE_TIMEOUT', 'queue'],
  ['SPEECH_STOPPING', 'job'],
  ['SPEECH_TIMEOUT', 'job'],
  ['SPEECH_UNCONFIGURED', 'configuration'],
  ['DICTIONARY_UNAVAILABLE', 'dictionary'],
  ['WORD_MISMATCH', 'dictionary'],
  ['INVALID_WORD', 'request'],
  ['BODY_TOO_LARGE', 'request'],
  ['DAILY_BUDGET', 'request'],
  ['RATE_LIMITED', 'request'],
  ['UNAUTHORIZED', 'request'],
]);

const messages = new Map();
function register(reason, stage, ...values) {
  for (const value of values) messages.set(value, { reason, stage });
}
register('JAPANESE_CONTENT_MISMATCH', 'V2', '这段发音与词卡不一致，请重试。');
register('JAPANESE_TOO_LONG', 'A2', '日语发音异常偏长，请重试。');
register('SPEECH_VERIFICATION_FORMAT', 'V2', '发音核验响应异常（V2），请重试。');
register('SPEECH_RESPONSE_FORMAT', 'S2', '百炼响应格式异常（S2），请重试。');
register('SPEECH_UPSTREAM_AUTH', 'S2', '百炼语音密钥或模型权限无效，请检查配置。');
register('SPEECH_UPSTREAM_AUTH', 'V2', '发音核验权限无效（V2），请检查百炼语音识别权限。');
register('SPEECH_UPSTREAM_RATE_LIMITED', 'S2', '语音请求较多，请稍后重试。');
register('SPEECH_UPSTREAM_RATE_LIMITED', 'V2', '发音核验请求较多，请稍后重试。');
register('SPEECH_AUDIO_URL_INVALID', 'S2', '百炼未返回有效音频，请重试。');
register('SPEECH_UPSTREAM_HTTP', 'A2', '示范音下载失败，请重试。');
register('SPEECH_AUDIO_SIZE', 'A2', '音频数据超过上限。', '示范音大小异常，请重试。');
register('SPEECH_AUDIO_FORMAT', 'A2', '语音服务返回了无效 WAV 音频。', '语音音频不完整。',
  '语音服务需要返回 PCM WAV 音频。', '语音音频参数异常。', '没有可播放的语音。',
  '语音片段格式不一致，请重试。');
register('SPEECH_UNCONFIGURED', 'configuration', '请先填写语音密钥并重新构建安装包。');
register('SPEECH_TIMEOUT', 'job', '示范音生成超时，请重试。');

for (const [stage, description] of [
  ['S1', '百炼连接失败'], ['S2', '百炼响应解析失败'],
  ['A1', '发音音频下载失败'], ['A2', '发音音频读取失败'],
  ['V1', '发音内容核验连接失败'], ['V2', '发音内容核验解析失败'],
]) {
  const reason = stage.endsWith('1') ? 'SPEECH_CONNECT_FAILED' :
    stage === 'A2' ? 'SPEECH_RESPONSE_READ_FAILED' : 'SPEECH_RESPONSE_PARSE_FAILED';
  register(reason, stage, `${description}（${stage}），请检查手机网络后重试。`);
  register('SPEECH_REQUEST_TIMEOUT', stage, `语音请求超时（${stage}），请重试。`);
}

function safeString(error, key) {
  // A logging helper must also survive non-Error throws and hostile getters.
  try {
    const value = error?.[key];
    return typeof value === 'string' && value.length <= 2048 ? value : '';
  } catch { return ''; }
}

/**
 * Safe terminal-failure classification, including failures after HTTP 200.
 * S1/S2: TTS request/response; A1/A2: audio request/read and validation;
 * V1/V2: ASR request/response and full-transcript validation.
 * Legacy errors lack structured stage data, so only exact application-owned
 * messages are recognized. Unknown provider messages deliberately stay unknown.
 * The result contains exactly {reason, stage}; neither field is free-form.
 */
export function classifySpeechFailure(error) {
  const code = safeString(error, 'code');
  if (codes.has(code)) return { reason: code, stage: codes.get(code) };
  const message = safeString(error, 'message');
  if (messages.has(message)) return { ...messages.get(message) };
  if (/^百炼语音合成失败（HTTP [45]\d{2}），请重试。$/.test(message)) {
    return { reason: 'SPEECH_UPSTREAM_HTTP', stage: 'S2' };
  }
  if (/^发音核验失败（V2，HTTP [45]\d{2}），请重试。$/.test(message)) {
    return { reason: 'SPEECH_UPSTREAM_HTTP', stage: 'V2' };
  }
  const name = safeString(error, 'name');
  if (name === 'AbortError') return { reason: 'SPEECH_CANCELLED', stage: 'unknown' };
  if (name === 'TimeoutError') return { reason: 'SPEECH_REQUEST_TIMEOUT', stage: 'unknown' };
  return { reason: 'SPEECH_PREPARATION_UNKNOWN', stage: 'unknown' };
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifySpeechFailure } from '../speech-service/speech-failure.mjs';
import { ServiceError } from '../speech-service/verified-queue.mjs';
import { createBailianSpeech } from '../modules/bailian-speech.js';
import { validateSpeechTranscript } from '../modules/speech-validation.js';
import { readPcmWav } from '../modules/wav.js';
import { pcmWav } from './wav-fixture.mjs';

const settings = { apiKey: 'private-test-key', region: 'cn', model: 'qwen3-tts-flash',
  voice: 'Cherry', requestIntervalMs: 0, requestTimeoutMs: 1000, timeoutMs: 5000 };
const privateDetail = 'private-word https://private.example/audio?key=secret private-test-key';

function thrown(fn) {
  try { fn(); } catch (error) { return error; }
  assert.fail('Expected an error');
}

function provider({ fail, hang, transcript = 'ほん', bytes = pcmWav() } = {}) {
  const stages = [];
  const request = async (url, options) => {
    const kind = url.endsWith('/chat/completions') ? 'V' : options.method === 'POST' ? 'S' : 'A';
    stages.push(`${kind}1`);
    if (fail === `${kind}1`) throw new Error(privateDetail);
    if (hang === `${kind}1`) return new Promise(() => {});
    const consume = async () => {
      stages.push(`${kind}2`);
      if (fail === `${kind}2`) throw new Error(privateDetail);
      if (hang === `${kind}2`) return new Promise(() => {});
      if (kind === 'A') return bytes;
      if (kind === 'V') return { choices: [{ message: { content: transcript } }] };
      return { output: { audio: { url: 'https://test.oss-cn-beijing.aliyuncs.com/word.wav' } } };
    };
    return { status: 200, ok: true, headers: new Headers(), json: consume, arrayBuffer: consume };
  };
  return { request, stages };
}

test('real transcript and WAV validators retain distinct terminal classifications', () => {
  assert.deepEqual(classifySpeechFailure(thrown(() => validateSpeechTranscript(
    { choices: [{ message: { content: 'ほんです。' } }] }, ['ほん']))),
  { reason: 'JAPANESE_CONTENT_MISMATCH', stage: 'V2' });
  assert.deepEqual(classifySpeechFailure(thrown(() => validateSpeechTranscript({ choices: [] }, ['ほん']))),
    { reason: 'SPEECH_VERIFICATION_FORMAT', stage: 'V2' });
  assert.deepEqual(classifySpeechFailure(thrown(() => readPcmWav(new Uint8Array(4)))),
    { reason: 'SPEECH_AUDIO_FORMAT', stage: 'A2' });
});

test('a rejected full transcript after three HTTP 200 responses is visible without releasing audio', async (context) => {
  context.mock.method(console, 'info', () => {});
  context.mock.method(console, 'warn', () => {});
  const upstream = provider({ transcript: 'ほんです。' });
  const speech = createBailianSpeech(settings, upstream.request);
  await assert.rejects(speech.synthesize('ほん'), (error) => {
    assert.deepEqual(classifySpeechFailure(error), { reason: 'JAPANESE_CONTENT_MISMATCH', stage: 'V2' });
    return true;
  });
  assert(upstream.stages.includes('V2'));
  assert.equal(speech.canPrepareLocally('ほん'), false, 'Rejected audio must never enter the playable cache');
});

test('real duration rejection is distinguishable from transcript mismatch', async (context) => {
  context.mock.method(console, 'info', () => {});
  context.mock.method(console, 'warn', () => {});
  const upstream = provider({ bytes: pcmWav(Array(24000 * 12).fill(1000)) });
  const speech = createBailianSpeech(settings, upstream.request);
  await assert.rejects(speech.synthesize('ほん'), (error) => {
    assert.deepEqual(classifySpeechFailure(error), { reason: 'JAPANESE_TOO_LONG', stage: 'A2' });
    return true;
  });
  assert.equal(speech.canPrepareLocally('ほん'), false);
});

test('the actual speech pipeline classifies all six network failure stages without private details', async (context) => {
  context.mock.method(console, 'info', () => {});
  context.mock.method(console, 'warn', () => {});
  for (const stage of ['S1', 'S2', 'A1', 'A2', 'V1', 'V2']) {
    await context.test(stage, async () => {
      const upstream = provider({ fail: stage });
      const speech = createBailianSpeech(settings, upstream.request);
      await assert.rejects(speech.synthesize('ほん'), (error) => {
        const result = classifySpeechFailure(error);
        assert.deepEqual(result, { reason: stage.endsWith('1') ? 'SPEECH_CONNECT_FAILED' :
          stage === 'A2' ? 'SPEECH_RESPONSE_READ_FAILED' : 'SPEECH_RESPONSE_PARSE_FAILED', stage });
        assert.doesNotMatch(JSON.stringify(result), /private|secret|https|ほん/);
        return true;
      });
      assert.equal(speech.canPrepareLocally('ほん'), false);
    });
  }
});

test('stage timeouts are classified separately from overall job timeouts', async (context) => {
  context.mock.method(console, 'info', () => {});
  context.mock.method(console, 'warn', () => {});
  for (const stage of ['S1', 'S2', 'A1', 'A2', 'V1', 'V2']) {
    await context.test(stage, async () => {
      const upstream = provider({ hang: stage });
      const speech = createBailianSpeech({ ...settings, requestTimeoutMs: 10 }, upstream.request);
      await assert.rejects(speech.synthesize('ほん'), (error) => {
        assert.deepEqual(classifySpeechFailure(error), { reason: 'SPEECH_REQUEST_TIMEOUT', stage });
        return true;
      });
    });
  }
  const upstream = provider({ hang: 'S1' });
  const speech = createBailianSpeech({ ...settings, timeoutMs: 10 }, upstream.request);
  await assert.rejects(speech.synthesize('ほん'), (error) => {
    assert.deepEqual(classifySpeechFailure(error), { reason: 'SPEECH_TIMEOUT', stage: 'job' });
    return true;
  });
});

test('upstream HTTP, authorization, throttling and invalid audio retain safe separate reasons', () => {
  const cases = [
    ['百炼语音合成失败（HTTP 503），请重试。', 'SPEECH_UPSTREAM_HTTP', 'S2'],
    ['发音核验失败（V2，HTTP 500），请重试。', 'SPEECH_UPSTREAM_HTTP', 'V2'],
    ['示范音下载失败，请重试。', 'SPEECH_UPSTREAM_HTTP', 'A2'],
    ['百炼语音密钥或模型权限无效，请检查配置。', 'SPEECH_UPSTREAM_AUTH', 'S2'],
    ['发音核验权限无效（V2），请检查百炼语音识别权限。', 'SPEECH_UPSTREAM_AUTH', 'V2'],
    ['语音请求较多，请稍后重试。', 'SPEECH_UPSTREAM_RATE_LIMITED', 'S2'],
    ['发音核验请求较多，请稍后重试。', 'SPEECH_UPSTREAM_RATE_LIMITED', 'V2'],
    ['百炼响应格式异常（S2），请重试。', 'SPEECH_RESPONSE_FORMAT', 'S2'],
    ['发音核验响应异常（V2），请重试。', 'SPEECH_VERIFICATION_FORMAT', 'V2'],
    ['百炼未返回有效音频，请重试。', 'SPEECH_AUDIO_URL_INVALID', 'S2'],
    ['音频数据超过上限。', 'SPEECH_AUDIO_SIZE', 'A2'],
    ['示范音大小异常，请重试。', 'SPEECH_AUDIO_SIZE', 'A2'],
    ['语音服务需要返回 PCM WAV 音频。', 'SPEECH_AUDIO_FORMAT', 'A2'],
    ['请先填写语音密钥并重新构建安装包。', 'SPEECH_UNCONFIGURED', 'configuration'],
  ];
  for (const [message, reason, stage] of cases) {
    assert.deepEqual(classifySpeechFailure(new Error(message)), { reason, stage });
  }
});

test('structured service errors preserve reason but do not expose status, message or retry metadata', () => {
  for (const [code, stage] of [
    ['SPEECH_QUEUE_TIMEOUT', 'queue'], ['SPEECH_BUSY', 'queue'],
    ['SPEECH_TIMEOUT', 'job'], ['SPEECH_STOPPING', 'job'],
    ['DICTIONARY_UNAVAILABLE', 'dictionary'], ['WORD_MISMATCH', 'dictionary'],
    ['DAILY_BUDGET', 'request'], ['INVALID_WORD', 'request'], ['BODY_TOO_LARGE', 'request'],
    ['SPEECH_UNCONFIGURED', 'configuration'], ['SPEECH_INVALID', 'A2'],
  ]) {
    assert.deepEqual(classifySpeechFailure(new ServiceError(503, code, privateDetail, 3)), { reason: code, stage });
  }
  // A structured validation failure wins over a generic/old display message.
  assert.deepEqual(classifySpeechFailure(Object.assign(new Error('示范音生成超时，请重试。'), {
    code: 'JAPANESE_CONTENT_MISMATCH', cause: new Error(privateDetail),
  })), { reason: 'JAPANESE_CONTENT_MISMATCH', stage: 'V2' });
});

test('untrusted diagnostics are bounded, non-throwing and never echoed', () => {
  const unknown = { reason: 'SPEECH_PREPARATION_UNKNOWN', stage: 'unknown' };
  const poisoned = new Proxy({}, { get() { throw new Error(privateDetail); } });
  for (const value of [null, undefined, 4, privateDetail, Symbol('private'), poisoned,
    { code: '__proto__', message: privateDetail, stage: 'https://private.example', stack: privateDetail },
    { code: { toString() { throw new Error(privateDetail); } }, message: privateDetail },
    new Error('百炼语音合成失败（HTTP 200），请重试。'),
    new Error(`百炼语音合成失败（HTTP 500），请重试。 ${privateDetail}`),
    new Error('语音请求超时（S1），请重试。'.repeat(500)),
    { code: privateDetail, message: privateDetail, cause: new Error(privateDetail) },
  ]) assert.deepEqual(classifySpeechFailure(value), unknown);
  assert.deepEqual(classifySpeechFailure({ name: 'AbortError', message: privateDetail }),
    { reason: 'SPEECH_CANCELLED', stage: 'unknown' });
  assert.deepEqual(classifySpeechFailure({ name: 'TimeoutError', message: privateDetail }),
    { reason: 'SPEECH_REQUEST_TIMEOUT', stage: 'unknown' });
  const result = classifySpeechFailure({ code: 'JAPANESE_TOO_LONG' });
  result.stage = privateDetail;
  assert.deepEqual(classifySpeechFailure({ code: 'JAPANESE_TOO_LONG' }),
    { reason: 'JAPANESE_TOO_LONG', stage: 'A2' }, 'Callers cannot mutate later classifications');
});

// Bounded, explicitly invoked real-provider diagnostic. Not an app runtime file.
// Preserve failed clips for inspection; never promote them into production cache.
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { createHash } from 'node:crypto';
import { createBailianSpeech } from '../modules/bailian-speech.js';
import { createBundledDictionary, dictionaryInfo } from '../modules/dictionary-assets.js';
import { readPcmWav, MAX_AUDIO_BYTES } from '../modules/wav.js';
import { japaneseDurationLimit } from '../modules/speech-protocol.js';
import { expectedSpeechTexts, speechTextKey, sameDictionaryPronunciation } from '../modules/speech-validation.js';

const root = resolve(import.meta.dirname, '..');
const output = resolve(root, 'output/bowl-diagnosis-0.8.1');
const reportPath = resolve(output, 'voice-comparison.json');
try { await access(reportPath); throw new Error('Diagnostic already exists; refusing paid duplicate run'); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
loadEnvFile(resolve(root, 'speech-service/.env'));
const settings = {
  apiKey: process.env.DASHSCOPE_API_KEY || '', region: process.env.DASHSCOPE_REGION || 'cn',
  apiHost: process.env.DASHSCOPE_API_HOST || '',
  model: process.env.TTS_MODEL || 'qwen3-tts-flash',
  voice: process.env.TTS_VOICE || 'Cherry',
  parallelVerification: true, retryNetworkErrors: true,
  timeoutMs: 30000, requestTimeoutMs: 15000,
};
if (!settings.apiKey) throw new Error('Local speech configuration missing');
const samples = [
  ['rice-bowl', '茶碗', 'ちゃわん', '1597530:0:0'],
  ['ceramic-bowl', '碗', 'わん', '1562840:0:0'],
  ['wooden-bowl', 'お椀', 'おわん', '2858079:0:0'],
  ['bowl-katakana', 'ボウル', 'ぼうる', '1123750:0:0'],
  ['book', '本', 'ほん', '1522150:0:0'],
  ['plate', '皿', 'さら', '1299680:0:0'],
  ['towel', 'タオル', 'たおる', '1076170:0:0'],
  ['streetlamp', '街灯', 'がいとう', '1204620:0:0'],
].map(([id, japanese, reading, candidate]) => ({ id, japanese, reading, candidate, dictionaryEdition: '2026-10-18' }));
const voices = ['Cherry', 'Ono Anna'];
const unavailableVoices = {};
const startedAt = new Date().toISOString();
const dictionary = createBundledDictionary();
const rows = [];
await mkdir(resolve(output, 'quarantine'), { recursive: true });
await mkdir(resolve(output, 'automatically-accepted'), { recursive: true });
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const safeCode = (error) => {
  if (typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code)) return error.code;
  if (/超时|timeout/i.test(error?.message || '')) return 'NETWORK_OR_JOB_TIMEOUT';
  if (error?.name === 'AbortError') return 'CANCELLED';
  return 'REQUEST_OR_VALIDATION_FAILED';
};
const safeTranscript = (value) => typeof value === 'string'
  ? value.slice(0, 240).replace(/https?:\/\/\S+/g, '[redacted-url]').replace(/sk-[A-Za-z0-9_-]+/g, '[redacted-key]')
  : null;
async function save() {
  await writeFile(reportPath, JSON.stringify({
    schema: 1, scope: 'Bounded comparison of two voices across eight exact dictionary nouns, including four bowl forms. Current production synthesis text/ASR/full-string and duration gates unchanged. Not human listening, real glasses testing or a production cache update. ASR mismatch alone cannot identify whether TTS or ASR is wrong.',
    generatedAt: new Date().toISOString(),
    source: 'https://help.aliyun.com/zh/model-studio/qwen-tts-voice-list',
    startedAt, model: settings.model, voices, unavailableVoices, asrModel: 'qwen3-asr-flash',
    dictionaryEdition: dictionaryInfo.edition, requestLimits: { words: 8, voices: 2, ttsRequestsPerWordPerVoice: 2, totalTtsRequests: 32, asrRequestsPerWordPerVoice: 6 },
    total: rows.length, passed: rows.filter((row) => row.automaticValidation).length,
    ttsRequests: rows.reduce((n, row) => n + row.calls.filter((call) => call.kind === 'tts').length, 0),
    byVoice: voices.map((voice) => { const list = rows.filter((row) => row.voice === voice); return { voice, evaluated: list.length, passed: list.filter((row) => row.automaticValidation).length, ttsRequests: list.reduce((n, row) => n + row.calls.filter((call) => call.kind === 'tts').length, 0) }; }),
    records: rows,
  }, null, 2) + '\n');
}
for (const voice of voices) {
settings.voice = voice;
const voiceSlug = voice.toLowerCase().replaceAll(' ', '-');
await mkdir(resolve(output, 'quarantine', voiceSlug), { recursive: true });
await mkdir(resolve(output, 'automatically-accepted', voiceSlug), { recursive: true });
for (const sample of samples) {
  if (!/^[a-z0-9-]+$/.test(sample.id) || !/^\d+:\d+:\d+$/.test(sample.candidate) ||
      sample.dictionaryEdition !== dictionaryInfo.edition) throw new Error('Invalid sample identity');
  const candidate = (await dictionary.lookup(sample.japanese, sample.reading, 64))
    .find((item) => item.key === sample.candidate && item.reading === sample.reading);
  if (!candidate) throw new Error(`Exact dictionary candidate missing for ${sample.id}`);
  const card = { japanese: sample.japanese, reading: sample.reading, dictionaryStatus: 'matched',
    dictionaryCandidate: candidate.key, dictionaryEntryId: candidate.entryId, dictionarySense: candidate.sense };
  const row = { id: sample.id, voice, japanese: sample.japanese, reading: sample.reading, candidate: sample.candidate,
    gloss: candidate.gloss,
    automaticValidation: false, humanAudition: 'pending', calls: [], clips: [], blockedRequests: [] };
  rows.push(row);
  const urls = new Map();
  const originalClipBytes = new Map();
  let tts = 0;
  let asr = 0;
  const pendingRequests = new Set();
  const expected = expectedSpeechTexts(sample.reading, card);
  const inspectRequest = async (url, options) => {
    const payload = options.method === 'POST' ? JSON.parse(options.body) : null;
    const kind = payload ? payload.input ? 'tts' : 'asr' : 'download';
    if ((kind === 'tts' && ++tts > 2) || (kind === 'asr' && ++asr > 6)) {
      row.blockedRequests.push({ kind, reason: 'DIAGNOSTIC_BUDGET', networkSent: false });
      throw Object.assign(new Error('Diagnostic request budget exhausted'), { code: 'DIAGNOSTIC_BUDGET' });
    }
    const attempt = kind === 'tts' ? tts : kind === 'asr'
      ? urls.get(payload.messages?.[0]?.content?.[0]?.input_audio?.data) : urls.get(url);
    const call = { kind, attempt: attempt || null, status: 0, elapsedMs: null };
    if (kind === 'tts') call.text = payload.input.text;
    row.calls.push(call);
    const started = performance.now();
    try {
      const response = await fetch(url, options);
      call.status = response.status;
      if (kind === 'tts' && [400, 401, 403, 404].includes(response.status)) {
        unavailableVoices[voice] = { status: response.status, stoppedAfter: sample.id };
        const body = await response.clone().json().catch(() => ({}));
        if (typeof body.code === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(body.code)) call.providerCode = body.code;
      }
      if (response.ok && kind === 'tts') {
        const result = await response.clone().json();
        const link = result.output?.audio?.url;
        if (typeof link === 'string') {
          const normalized = new URL(link); normalized.protocol = 'https:';
          urls.set(normalized.href, attempt);
        }
      }
      if (response.ok && kind === 'asr') {
        const result = await response.clone().json();
        call.transcript = safeTranscript(result.choices?.[0]?.message?.content);
        call.finishReason = result.choices?.[0]?.finish_reason || null;
        const normalized = speechTextKey(call.transcript);
        if (!normalized) call.diagnosis = 'asr-empty-transcript';
        else if (expected.includes(normalized)) call.diagnosis = 'exact-content-match';
        else {
          const alternatives = await dictionary.lookup(normalized, sample.reading, 64);
          if (alternatives.some((item) => sameDictionaryPronunciation(item, card, sample.reading, normalized))) {
            call.diagnosis = 'same-entry-reading-sense-variant';
          } else if (expected.some((text) => normalized === text + text)) call.diagnosis = 'asr-repeated-word';
          else if (expected.some((text) => normalized.includes(text) && normalized.length > text.length)) {
            call.diagnosis = 'asr-extra-content';
          } else call.diagnosis = 'asr-different-text';
        }
      }
      if (response.ok && kind === 'download') {
        if (Number(response.headers.get('Content-Length')) > MAX_AUDIO_BYTES) throw new Error('Diagnostic audio too large');
        const bytes = new Uint8Array(await response.clone().arrayBuffer());
        if (bytes.length > MAX_AUDIO_BYTES) throw new Error('Diagnostic audio too large');
        const clip = { attempt, file: `quarantine/${voiceSlug}/${sample.id}-attempt-${attempt}.wav`,
          bytes: bytes.length, sha256: hash(bytes), automaticValidation: false };
        try {
          const wav = readPcmWav(bytes);
          clip.seconds = wav.pcm.length / wav.blockAlign / wav.sampleRate;
          clip.pcmSha256 = hash(wav.pcm);
          clip.durationLimit = japaneseDurationLimit(sample.reading);
          clip.durationValid = clip.seconds <= clip.durationLimit;
          clip.diagnosis = clip.durationValid ? 'valid-pcm-duration' : 'audio-too-long';
        } catch { clip.diagnosis = 'malformed-wav'; }
        await writeFile(resolve(output, clip.file), bytes);
        originalClipBytes.set(attempt, clip.pcmSha256);
        row.clips.push(clip);
      }
      return response;
    } catch (error) { call.error = safeCode(error); throw error; }
    finally {
      call.elapsedMs = Math.round(performance.now() - started);
      if (call.error === 'CANCELLED' && call.elapsedMs >= settings.requestTimeoutMs - 100) {
        call.error = 'REQUEST_TIMEOUT';
      }
    }
  };
  const trackedRequest = (url, options) => {
    const operation = inspectRequest(url, options);
    pendingRequests.add(operation);
    return operation.finally(() => pendingRequests.delete(operation));
  };
  const speech = createBailianSpeech(settings, trackedRequest, {}, dictionary);
  const started = performance.now();
  try {
    const bytes = await speech.synthesize(sample.reading, undefined, card);
    const wav = readPcmWav(bytes);
    row.seconds = wav.pcm.length / wav.blockAlign / wav.sampleRate;
    row.automaticValidation = true;
    row.audio = `automatically-accepted/${voiceSlug}/${sample.id}.wav`;
    await writeFile(resolve(output, row.audio), bytes);
    const matching = row.clips.findLast((clip) => originalClipBytes.get(clip.attempt) === hash(wav.pcm));
    if (matching) matching.automaticValidation = true;
  } catch (error) {
    row.error = row.blockedRequests.length ? 'DIAGNOSTIC_BUDGET' : safeCode(error);
  } finally {
    speech.clear();
    // Parallel verification may be aborted after an invalid-length download.
    // Finish recording its cancellation before the final diagnostic snapshot.
    await Promise.allSettled([...pendingRequests]);
  }
  row.elapsedMs = Math.round(performance.now() - started);
  row.diagnoses = [...new Set([
    ...row.calls.filter((call) => call.kind === 'asr').map((call) => call.diagnosis).filter(Boolean),
    ...row.calls.filter((call) => call.error).map((call) => `${call.kind}:${call.error}`),
    ...row.clips.filter((clip) => !clip.durationValid).map((clip) => clip.diagnosis),
  ])];
  await save();
  console.log(JSON.stringify({ id: row.id, voice, passed: row.automaticValidation,
    elapsedMs: row.elapsedMs, diagnoses: row.diagnoses }));
  if (unavailableVoices[voice]) break;
}
}

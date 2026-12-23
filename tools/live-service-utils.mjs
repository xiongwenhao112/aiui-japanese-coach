import { readPcmWav } from '../modules/wav.js';
import { SPEECH_VALIDATION_VERSION } from '../modules/speech-validation.js';
import { japaneseDurationLimit } from '../modules/speech-protocol.js';

const meaningKey = (value) => String(value).toLowerCase().replace(/\([^)]*\)/g, '')
  .replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const wholeMeaning = (value) => String(value).toLowerCase().replace(/\s+/g, ' ').trim();

export function uniqueCandidate(word, candidates) {
  const eligible = candidates.filter((item) => item.reading === word.reading && item.japanese === word.japanese && item.pos?.includes('n'));
  const exact = eligible.filter((item) => item.gloss.split(';').some((part) =>
    word.glossTerms.some((term) => wholeMeaning(part) === wholeMeaning(term))));
  const matches = exact.length ? exact : eligible.filter((item) => item.gloss.split(';').some((part) =>
    word.glossTerms.some((term) => meaningKey(part) === meaningKey(term))));
  const identities = new Map(matches.map((item) => [`${item.entryId}:${item.sense}:${item.reading}`, item]));
  if (identities.size !== 1) throw new Error(identities.size ? 'AMBIGUOUS_DICTIONARY_SENSE' : 'NO_EXACT_DICTIONARY_SENSE');
  return [...identities.values()][0];
}

export async function lookupCandidate(origin, word) {
  const response = await fetch(new URL('/v1/lookup', origin), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ queries: [{ id: word.id, japanese: word.japanese, reading: word.reading, limit: 64 }] }),
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`DICTIONARY_HTTP_${response.status}`);
  const value = await response.json();
  return { candidate: uniqueCandidate(word, value.results?.[0]?.candidates || []), dictionary: value.dictionary };
}

export function speechBody(card) {
  return JSON.stringify({ text: card.reading, card: { japanese: card.japanese, hiragana: card.reading,
    dictionaryStatus: card.dictionaryStatus || 'matched',
    dictionaryCandidate: card.dictionaryCandidate || card.key || '' } });
}

export async function requestVerifiedAudio(origin, card, { traceId, timeoutMs = 50000 } = {}) {
  const started = performance.now();
  const response = await fetch(new URL('/v1/speech', origin), {
    method: 'POST', headers: { 'Content-Type': 'application/json',
      ...(traceId ? { 'X-Experience-Trace': traceId } : {}) },
    body: speechBody(card), signal: AbortSignal.timeout(timeoutMs),
  });
  const record = { status: response.status, cache: response.headers.get('X-Speech-Cache') || 'unknown',
    requestId: response.headers.get('X-Request-Id'), elapsedMs: Math.round(performance.now() - started) };
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    return { record: { ...record, code: typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'HTTP_ERROR',
      elapsedMs: Math.round(performance.now() - started) } };
  }
  if (response.headers.get('X-Speech-Validation') !== String(SPEECH_VALIDATION_VERSION) ||
    !/^audio\/(?:wav|x-wav)(?:;|$)/i.test(response.headers.get('Content-Type') || '')) throw new Error('INVALID_AUDIO_PROTOCOL');
  const bytes = new Uint8Array(await response.arrayBuffer());
  const wave = readPcmWav(bytes);
  const seconds = wave.pcm.length / wave.blockAlign / wave.sampleRate;
  if (seconds > japaneseDurationLimit(card.reading)) throw new Error('AUDIO_DURATION_MISMATCH');
  return { bytes, record: { ...record, bytes: bytes.length, audioSeconds: seconds,
    elapsedMs: Math.round(performance.now() - started), automaticValidation: true, humanAudition: 'pending' } };
}

export function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

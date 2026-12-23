// Offline audit of previously captured provider results. Never synthesize, load
// credentials, re-transcribe, play quarantined audio or write a speech cache.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, sep } from 'node:path';
import { createBundledDictionary, dictionaryInfo } from '../modules/dictionary-assets.js';
import { readPcmWav, MAX_AUDIO_BYTES } from '../modules/wav.js';
import { japaneseDurationLimit } from '../modules/speech-protocol.js';
import { SPEECH_VALIDATION_VERSION, expectedSpeechTexts, speechTranscript,
  validateSpeechTranscript, sameDictionaryPronunciation } from '../modules/speech-validation.js';

globalThis.fetch = () => { throw new Error('Network forbidden in offline replay'); };
const root = resolve(import.meta.dirname, '..');
const directory = resolve(root, 'output/bowl-diagnosis-0.8.1');
const sourceFile = resolve(directory, 'voice-comparison.json');
const destination = resolve(directory, 'validation-replay.json');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const sourceBytes = await readFile(sourceFile);
const sourceHash = hash(sourceBytes);
const source = JSON.parse(sourceBytes);
assert.equal(source.dictionaryEdition, dictionaryInfo.edition);
const dictionary = createBundledDictionary();
const policyFiles = ['modules/speech-validation.js', 'modules/speech-protocol.js',
  'modules/bailian-speech.js', 'modules/wav.js', 'modules/dictionary.js'];
const policy = [];
for (const file of policyFiles) policy.push({ file, sha256: hash(await readFile(resolve(root, file))) });
const identity = ({ key, entryId, sense, japanese, reading, gloss }) => ({ key, entryId, sense, japanese, reading, gloss });
const classification = (before, after) => before
  ? after ? 'originally-passed' : 'regression'
  : after ? 'newly-passed' : 'still-rejected';
const records = [];
let checkedFiles = 0;
for (const row of source.records) {
  const selected = (await dictionary.lookup(row.japanese, row.reading, 64))
    .find((candidate) => candidate.key === row.candidate && candidate.reading === row.reading);
  assert.ok(selected, `Selected dictionary identity missing: ${row.id}`);
  const card = { japanese: row.japanese, reading: row.reading, dictionaryStatus: 'matched',
    dictionaryCandidate: selected.key, dictionaryEntryId: selected.entryId, dictionarySense: selected.sense };
  const record = { id: row.id, voice: row.voice, japanese: row.japanese, reading: row.reading,
    selectedDictionaryIdentity: identity(selected),
    originalAutomaticValidation: row.automaticValidation,
    originalElapsedMs: row.elapsedMs, clips: [], missingAudioAttempts: [] };
  for (const clip of row.clips) {
    const path = resolve(directory, clip.file);
    assert.ok(path.startsWith(resolve(directory, 'quarantine') + sep), 'Replay accepts quarantine files only');
    const bytes = await readFile(path);
    const sha256 = hash(bytes);
    assert.equal(sha256, clip.sha256, `Original audio changed: ${clip.file}`);
    assert.equal(bytes.length, clip.bytes, `Original size changed: ${clip.file}`);
    checkedFiles++;
    const check = { attempt: clip.attempt, file: clip.file,
      originalAutomaticValidation: clip.automaticValidation,
      integrity: { algorithm: 'sha256', expected: clip.sha256, actual: sha256, matches: true, bytes: bytes.length },
      synthesisInput: row.calls.find((call) => call.kind === 'tts' && call.attempt === clip.attempt)?.text || null,
      audio: { sizeValid: bytes.length > 0 && bytes.length <= MAX_AUDIO_BYTES },
      asr: [], rejectionReasons: [] };
    try {
      const wav = readPcmWav(bytes);
      const pcmSha256 = hash(wav.pcm);
      assert.equal(pcmSha256, clip.pcmSha256, `Original PCM changed: ${clip.file}`);
      check.audio = { ...check.audio, formatValid: true, pcmSha256,
        sampleRate: wav.sampleRate, channels: wav.channels, bits: wav.bits,
        seconds: wav.pcm.length / wav.blockAlign / wav.sampleRate,
        durationLimit: japaneseDurationLimit(row.reading) };
      check.audio.durationValid = check.audio.seconds <= check.audio.durationLimit;
    } catch (error) {
      if (error.code === 'ERR_ASSERTION') throw error;
      check.audio.formatValid = false;
    }
    if (!check.audio.sizeValid || !check.audio.formatValid) check.rejectionReasons.push('INVALID_AUDIO');
    else if (!check.audio.durationValid) check.rejectionReasons.push('JAPANESE_TOO_LONG');
    const asrCalls = row.calls.filter((call) => call.kind === 'asr' && call.attempt === clip.attempt);
    for (const call of asrCalls) {
      const asr = { status: call.status, elapsedMs: call.elapsedMs, transcript: call.transcript ?? null,
        finishReason: call.finishReason ?? null, originalDiagnosis: call.diagnosis ?? null,
        error: call.error ?? null, fullTextPassed: false, dictionaryMatches: [] };
      if (call.status !== 200 || call.error || typeof call.transcript !== 'string') {
        asr.decision = 'ASR_RESULT_UNAVAILABLE';
        check.asr.push(asr);
        continue;
      }
      const result = { choices: [{ finish_reason: call.finishReason, message: { content: call.transcript } }] };
      try {
        asr.normalizedTranscript = speechTranscript(result);
        validateSpeechTranscript(result, expectedSpeechTexts(row.reading, card));
        asr.fullTextPassed = true;
        asr.decision = 'EXACT_FULL_TEXT_MATCH';
      } catch (error) {
        asr.decision = error.code || 'VALIDATION_ERROR';
        if (error.code === 'JAPANESE_CONTENT_MISMATCH' && asr.normalizedTranscript && asr.normalizedTranscript.length <= 80) {
          const candidates = await dictionary.lookup(asr.normalizedTranscript, row.reading, 64);
          asr.dictionaryMatches = candidates.map((candidate) => ({ ...identity(candidate),
            accepted: sameDictionaryPronunciation(candidate, card, row.reading, asr.normalizedTranscript) }));
          if (asr.dictionaryMatches.some((candidate) => candidate.accepted)) {
            asr.fullTextPassed = true;
            asr.decision = 'SAME_ENTRY_SENSE_FULL_TEXT_READING_VARIANT';
          }
        }
      }
      check.asr.push(asr);
    }
    const fullTextPassed = check.asr.some((asr) => asr.fullTextPassed);
    if (!fullTextPassed) {
      check.rejectionReasons.push(...new Set(check.asr.map((asr) => asr.decision)));
      if (!check.asr.length) check.rejectionReasons.push('ASR_RESULT_UNAVAILABLE');
    }
    check.replayAutomaticValidation = check.audio.sizeValid && !!check.audio.formatValid &&
      !!check.audio.durationValid && fullTextPassed;
    check.classification = classification(check.originalAutomaticValidation, check.replayAutomaticValidation);
    record.clips.push(check);
  }
  for (const call of row.calls.filter((call) => call.kind === 'tts')) {
    if (!row.clips.some((clip) => clip.attempt === call.attempt)) {
      record.missingAudioAttempts.push({ attempt: call.attempt, synthesisInput: call.text,
        status: call.status, error: call.error ?? null, replayAutomaticValidation: false,
        reason: 'NO_SAVED_AUDIO_CANNOT_CERTIFY' });
    }
  }
  record.replayAutomaticValidation = record.clips.some((clip) => clip.replayAutomaticValidation);
  record.classification = classification(record.originalAutomaticValidation, record.replayAutomaticValidation);
  records.push(record);
}
const clips = records.flatMap((record) => record.clips);
const counts = (items) => Object.fromEntries(['originally-passed', 'newly-passed', 'still-rejected', 'regression']
  .map((kind) => [kind, items.filter((item) => item.classification === kind).length]));
assert.equal(hash(await readFile(sourceFile)), sourceHash, 'Source report changed during replay');
for (const item of policy) assert.equal(hash(await readFile(resolve(root, item.file))), item.sha256,
  `Policy changed during replay: ${item.file}`);
const report = {
  schema: 1, kind: 'offline-existing-audio-and-asr-validation-replay', generatedAt: new Date().toISOString(),
  scope: 'Automatic replay of saved provider ASR full transcripts, exact dictionary identities, and original audio size/format/duration. No new synthesis or transcription, no listening assessment, no device test, and no production/default cache write.',
  limitations: ['ASR mismatch alone cannot establish whether TTS pronunciation or transcription was wrong.',
    'Results are for these retained samples; they do not predict fresh synthesis outcomes or measure current latency.',
    'Case passes mean at least one original saved attempt passes current rules, not a new end-to-end request.'],
  source: { file: 'voice-comparison.json', sha256: sourceHash, unchangedAfterReplay: true,
    ttsRequests: source.ttsRequests, savedAudioFiles: checkedFiles, originalLiveCases: source.total },
  policy: { validationVersion: SPEECH_VALIDATION_VERSION, dictionaryEdition: dictionaryInfo.edition,
    files: policy, fullTranscriptRequired: true, sameDictionaryEntryAndSenseRequired: true,
    durationLimitsUnchanged: true, sourceInputsUnchanged: true },
  newNetworkRequests: 0, newTtsRequests: 0, newAsrRequests: 0, cacheWrites: 0,
  integrity: { filesVerified: checkedFiles, mismatches: 0, algorithm: 'sha256', pcmAlsoChecked: true },
  summary: { clips: counts(clips), cases: counts(records), originalPassedClips: clips.filter((c) => c.originalAutomaticValidation).length,
    replayPassedClips: clips.filter((c) => c.replayAutomaticValidation).length,
    originalPassedCases: source.passed, replayPassedCases: records.filter((r) => r.replayAutomaticValidation).length,
    byVoice: source.voices.map((voice) => ({ voice,
      cases: counts(records.filter((r) => r.voice === voice)),
      clips: counts(records.filter((r) => r.voice === voice).flatMap((r) => r.clips)) })) },
  records,
};
assert.equal(report.summary.clips.regression, 0, 'Previously accepted sample regressed');
await writeFile(destination, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ report: destination, integrity: report.integrity, summary: report.summary }, null, 2));

// Explicitly invoked, bounded real gateway regression. Test words are fixtures,
// never recovered from private user photos/logs. No automatic retry loop.
import { mkdir, writeFile, access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { openDictionaryStore } from '../dictionary-service/store.mjs';
import { readPcmWav } from '../modules/wav.js';
import { japaneseDurationLimit } from '../modules/speech-protocol.js';
import { SPEECH_VALIDATION_VERSION } from '../modules/speech-validation.js';

const option = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
};
const origin = option('--origin', 'https://os.modverify.cn');
const output = resolve(option('--output', 'output/bowl-diagnosis-0.8.1/recovery-public'));
const reportPath = resolve(output, 'report.json');
try { await access(reportPath); throw new Error('Report exists; refusing duplicate paid check'); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
await mkdir(output, { recursive: true });
const dictionary = await openDictionaryStore();
let samples = [
  ['rice-bowl', '茶碗', 'ちゃわん', 'rice bowl; tea cup; teacup'],
  ['ceramic-bowl', '碗', 'わん', 'bowl (ceramic, porcelain)'],
  ['wooden-bowl', '椀', 'わん', 'bowl (wooden)'],
  ['honorific-bowl', 'お椀', 'おわん', 'bowl (wooden)'],
  ['bowl-katakana', 'ボウル', 'ぼうる', 'bowl'],
  ['towel', 'タオル', 'たおる', 'towel'],
  ['plate', '皿', 'さら', 'plate; dish; platter; disc'],
  ['chair', '椅子', 'いす', 'chair; seat; stool; bench'],
];
const only = option('--only', '');
if (only) {
  const ids = only.split(',');
  if (new Set(ids).size !== ids.length || ids.some((id) => !samples.some(([key]) => key === id))) {
    throw new Error('Unknown or duplicate test fixture');
  }
  samples = samples.filter(([id]) => ids.includes(id));
}
const records = [];
const report = { schema: 1, startedAt: new Date().toISOString(),
  scope: 'Real gateway HTTP and automatic full-audio validation. Desktop timing, not glasses speaker latency or human pronunciation certification.',
  dictionaryEdition: dictionary.info.edition, maxHttpSpeechRequests: samples.length * 2, records };
const save = () => writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
await save();
for (const [id, japanese, reading, gloss] of samples) {
  const candidates = (await dictionary.lookup(japanese, reading, 64)).filter((candidate) =>
    candidate.reading === reading && candidate.gloss === gloss);
  if (candidates.length !== 1) throw new Error(`Exact test candidate not unique: ${id}`);
  const candidate = candidates[0];
  const body = JSON.stringify({ text: reading, card: { japanese: candidate.japanese, hiragana: reading,
    dictionaryStatus: 'matched', dictionaryCandidate: candidate.key } });
  for (const pass of ['first', 'repeat']) {
    const row = { id, japanese, reading, candidate: candidate.key, pass, humanAudition: 'pending' };
    const started = Date.now();
    try {
      const response = await fetch(`${origin}/v1/speech`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(48000) });
      Object.assign(row, { status: response.status, requestId: response.headers.get('X-Request-Id'),
        cache: response.headers.get('X-Speech-Cache'), validation: response.headers.get('X-Speech-Validation') });
      if (response.ok) {
        if (row.validation !== String(SPEECH_VALIDATION_VERSION)) throw new Error('VALIDATION_VERSION');
        const bytes = new Uint8Array(await response.arrayBuffer());
        const wav = readPcmWav(bytes);
        row.seconds = wav.pcm.length / wav.blockAlign / wav.sampleRate;
        if (row.seconds > japaneseDurationLimit(reading)) throw new Error('DURATION');
        row.bytes = bytes.length;
        row.sha256 = createHash('sha256').update(bytes).digest('hex');
        row.audio = `${id}-${pass}.wav`;
        await writeFile(resolve(output, row.audio), bytes);
        row.automaticValidation = true;
      } else {
        const value = await response.json().catch(() => ({}));
        row.error = /^[A-Z0-9_]{1,64}$/.test(value.code || '') ? value.code : 'HTTP_ERROR';
      }
    } catch { row.error = 'TRANSPORT_OR_AUDIO_VALIDATION'; }
    row.elapsedMs = Date.now() - started;
    records.push(row);
    console.log(JSON.stringify(row));
    await save();
    // A failed initial request is recorded, not hammered to manufacture success.
    if (!row.automaticValidation) break;
  }
}
report.finishedAt = new Date().toISOString();
report.passedWords = samples.filter(([id]) => records.some((row) => row.id === id && row.automaticValidation)).length;
report.cachedRepeats = records.filter((row) => row.pass === 'repeat' && row.cache === 'hit' && row.automaticValidation).length;
await save();
if (report.passedWords !== samples.length || report.cachedRepeats !== samples.length) process.exitCode = 1;

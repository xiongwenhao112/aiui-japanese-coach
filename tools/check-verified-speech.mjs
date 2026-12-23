// Explicit live smoke check. Uses the deployed gateway (and may incur TTS/ASR
// usage on cold misses). No upstream credentials are read on this machine.
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { readPcmWav } from '../modules/wav.js';
import { SPEECH_VALIDATION_VERSION } from '../modules/speech-validation.js';

const output = resolve('output/verified-speech-0.7.0');
await mkdir(output, { recursive: true });
const origin = process.env.AIUI_SERVICE_ORIGIN || 'https://os.modverify.cn';
const cases = [['phone', 'スマートフォン', 'すまーとふぉん', /smartphone/i],
  ['keyboard', 'キーボード', 'きーぼーど', /keyboard/i],
  ['refrigerator', '冷蔵庫', 'れいぞうこ', /refrigerator/i]];
const records = [];
for (const [name, japanese, reading, meaning] of cases) {
  const lookup = await fetch(origin + '/v1/lookup', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ queries: [{ id: name, japanese, reading, limit: 64 }] }), signal: AbortSignal.timeout(10000) });
  if (!lookup.ok) throw new Error(`Dictionary HTTP ${lookup.status}`);
  const data = await lookup.json();
  const candidate = data.results?.[0]?.candidates.find((item) => item.reading === reading && meaning.test(item.gloss));
  if (!candidate) throw new Error('Expected real dictionary candidate absent: ' + name);
  const body = JSON.stringify({ text: reading, card: { japanese: candidate.japanese, hiragana: reading,
    dictionaryStatus: 'matched', dictionaryCandidate: candidate.key } });
  for (const pass of ['first', 'repeat']) {
    const started = Date.now();
    const response = await fetch(origin + '/v1/speech', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body, signal: AbortSignal.timeout(50000) });
    const record = { name, pass, status: response.status, elapsedMs: Date.now() - started,
      cache: response.headers.get('X-Speech-Cache'), validation: response.headers.get('X-Speech-Validation') };
    if (response.ok) {
      if (record.validation !== String(SPEECH_VALIDATION_VERSION)) throw new Error('Unexpected validation version');
      const bytes = new Uint8Array(await response.arrayBuffer());
      record.elapsedMs = Date.now() - started;
      const wav = readPcmWav(bytes);
      record.audioSeconds = wav.pcm.length / wav.blockAlign / wav.sampleRate;
      record.bytes = bytes.length;
      if (pass === 'first') await writeFile(resolve(output, `${name}.wav`), bytes);
    } else {
      const error = await response.json().catch(() => ({}));
      record.errorCode = error.code || 'HTTP_ERROR';
    }
    records.push(record);
    console.log(JSON.stringify(record));
    await writeFile(resolve(output, 'live-report.json'), JSON.stringify({
      scope: 'Real HTTPS gateway and provider audio; desktop-to-server timing, not physical glasses or human pronunciation certification.',
      records,
    }, null, 2));
  }
}
if (records.some((item) => item.status !== 200)) process.exitCode = 1;

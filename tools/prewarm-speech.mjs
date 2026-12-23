// Explicitly invoked, bounded live preparation. No scheduling or secret loading.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { lookupCandidate, requestVerifiedAudio, percentile } from './live-service-utils.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const input = resolve(option('--manifest', 'evaluation/common-speech-v1.json'));
const output = resolve(option('--output', 'output/prewarm-0.8.0'));
const origin = option('--origin', 'https://os.modverify.cn');
const max = Number(option('--max', '40'));
if (!Number.isInteger(max) || max < 1 || max > 100) throw new Error('--max must be 1..100');
if (new URL(origin).protocol !== 'https:') throw new Error('HTTPS required');
const manifest = JSON.parse(await readFile(input));
await mkdir(output, { recursive: true });
const records = [];
for (const word of manifest.words.slice(0, max)) {
  const record = { id: word.id, japanese: word.japanese, reading: word.reading, humanAudition: 'pending' };
  try {
    const { candidate, dictionary } = await lookupCandidate(origin, word);
    Object.assign(record, { candidate: candidate.key, gloss: candidate.gloss, dictionaryEdition: dictionary.edition });
    const { bytes, record: result } = await requestVerifiedAudio(origin, candidate);
    Object.assign(record, result);
    if (bytes) {
      record.audio = `${word.id}.wav`;
      await writeFile(resolve(output, record.audio), bytes);
    }
  } catch (error) {
    record.status = 'failed';
    record.code = /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'NETWORK_OR_VALIDATION_ERROR';
  }
  records.push(record);
  const successful = records.filter((row) => row.status === 200);
  await writeFile(resolve(output, 'report.json'), JSON.stringify({
    scope: 'Bounded server prewarming on explicitly selected common nouns; synthetic/model checks do not certify human pronunciation.',
    generatedAt: new Date().toISOString(), total: records.length, success: successful.length,
    p50Ms: percentile(successful.map((row) => row.elapsedMs), .5),
    p95Ms: percentile(successful.map((row) => row.elapsedMs), .95), records,
  }, null, 2));
  console.log(JSON.stringify({ id: record.id, status: record.status, cache: record.cache,
    code: record.code, elapsedMs: record.elapsedMs }));
  // Respect upstream and public gateway capacity. Failures remain visible.
  await new Promise((done) => setTimeout(done, 500));
}
if (records.some((row) => row.status !== 200)) process.exitCode = 1;

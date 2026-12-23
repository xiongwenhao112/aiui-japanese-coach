import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { createDictionary } from '../modules/dictionary.js';
import { dictionaryInfo } from '../modules/dictionary-assets.js';
import hot from '../modules/dictionary-hot.js';
import { resolveLearningCards } from '../modules/dictionary-learning.js';
import { parseObjects } from '../modules/recognition.js';
import { canSpeakCard } from '../modules/words.js';

const root = fileURLToPath(new URL('../', import.meta.url));
async function baseline(name) {
  let source = await readFile(resolve(root, 'output/performance-baseline', name), 'utf8');
  source = source.replace(/from '([^']+)'/g, (match, relative) => relative.startsWith('.')
    ? `from '${pathToFileURL(resolve(root, 'modules', relative)).href}'` : match);
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
}
const before = await baseline('dictionary-learning.js');
const oldDictionary = await baseline('dictionary.js');
const fixture = JSON.parse(await readFile(resolve(root, 'test-assets/performance-objects.json')));
const raw = fixture.objects.map((card, index) => ({ ...card, confidence: 0.98, visible: true, x: index / 10 }));
const reports = [];
for (const scenario of ['ten-clear-objects', 'nine-ready-one-needs-verification', 'verification-network-failure']) {
  for (const version of ['0.3.1', 'optimized']) {
    const old = version === '0.3.1';
    const dictionary = (old ? oldDictionary.createDictionary : createDictionary)(dictionaryInfo,
      async (group, number) => (await import(`../assets/dictionary/${group}-${String(number).padStart(3, '0')}.js`)).default(), 8, hot);
    const cards = parseObjects({ objects: raw.map((card, index) => scenario === 'ten-clear-objects' || index < 9
      ? card : { ...card, meaning: '' }) }, { draft: true });
    let calls = 0; let firstReadyMs;
    const started = performance.now();
    const result = await (old ? before.resolveLearningCards : resolveLearningCards)(cards, dictionary, async (prompt) => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 80));
      if (scenario === 'verification-network-failure') throw Error('network');
      const items = JSON.parse(prompt.slice(prompt.lastIndexOf('如下：\n') + 4));
      return { choices: items.map((item) => {
        const meaning = raw.find((card) => card.japanese === item.japanese).meaning;
        const norm = (s) => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
        const candidate = item.candidates.find((c) => c.gloss.split(';').some((g) => norm(g) === norm(meaning)));
        assert(candidate, item.japanese);
        return { objectId: item.objectId, source: 'dictionary', candidateKey: candidate.key, chinese: item.chinese, confidence: 0.98 };
      }) };
    }, undefined, undefined, (partial) => { if (firstReadyMs === undefined && partial.some(canSpeakCard)) firstReadyMs = performance.now() - started; });
    const finishedMs = performance.now() - started;
    if (old && result.some(canSpeakCard)) firstReadyMs = finishedMs;
    const warmStart = dictionary.stats().loads;
    for (const card of cards) await dictionary.lookup(card.japanese, card.reading);
    reports.push({ scenario, version, additionalModelRequests: calls, ready: result.filter(canSpeakCard).length,
      firstUsableCardMs: firstReadyMs === undefined ? null : Math.round(firstReadyMs), completedMs: Math.round(finishedMs),
      warmRepeatShardLoads: dictionary.stats().loads - warmStart });
  }
}
const report = { scope: 'Controlled Node benchmark with the real full dictionary and hand-authored lexical data. Each simulated follow-up model request waits 80 ms. Excludes camera, photo upload, live vision, actual model latency, TTS and physical glasses. Not an accuracy percentage or real-device speed claim.', reports };
assert.equal(reports[1].additionalModelRequests, 0);
assert(reports[3].firstUsableCardMs < reports[3].completedMs);
assert.equal(reports[5].additionalModelRequests, 1);
await mkdir(resolve(root, 'output/performance'), { recursive: true });
await writeFile(resolve(root, 'output/performance/report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));

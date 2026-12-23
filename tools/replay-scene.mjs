// Replay real device scenes through the real client pipeline.
//
// Feed the vision answers captured by diagnostics back into services.identify()
// and prepareScene(), using the production endpoints. This exercises parse,
// resolve, card construction, audio preparation and the choice flow without a
// pair of glasses, and prints per-card results.
//
//   node tools/replay-scene.mjs /tmp/scenes.json

import { readFile } from 'node:fs/promises';
import { createServices, Cancelled } from '../modules/services.js';
import { cardFromRow } from '../modules/lexicon-resolve.js';
import { createRemoteDictionary } from '../modules/remote-dictionary.js';

const BASE = process.env.REPLAY_BASE || 'https://os.modverify.cn';
const file = process.argv[2] || '/tmp/scenes.json';
const scenes = JSON.parse(await readFile(file, 'utf8'));
const edition = '2026-10-18';

function stubModel(answer) {
  let calls = 0;
  globalThis.LanguageModel = {
    availability: async () => 'available',
    create: async () => ({
      prompt: async () => {
        calls += 1;
        if (calls === 1) return answer;
        // The second pass expects choices; without a real model we answer
        // honestly that nothing was resolved.
        return JSON.stringify({ choices: [] });
      },
      destroy() {},
    }),
  };
  return () => calls;
}

const options = {
  speechProvider: 'server',
  speechEndpoint: `${BASE}/v1/speech`,
  audioEndpoint: `${BASE}/v1/audio`,
  lexiconEndpoint: `${BASE}/v1/resolve`,
  metricsEndpoint: '',
  dictionary: createRemoteDictionary({ endpoint: `${BASE}/v1/lookup`, info: { edition } }, {}),
  modelTimeoutMs: 30000, verificationTimeoutMs: 20000, resolveTimeoutMs: 8000,
  audioTimeoutMs: 8000, wordPreparationTimeoutMs: 10000,
  preparationConcurrency: 2, preparationTimeoutMs: 45000,
};

const device = { arrayBufferToBase64: (bytes) => Buffer.from(bytes).toString('base64') };

for (const scene of scenes) {
  const calls = stubModel(scene.answer);
  const services = createServices(options, device);
  const started = Date.now();
  const phases = [];
  const photo = new Blob([new Uint8Array(2048)], { type: 'image/jpeg' });
  let cards;
  try {
    cards = await services.prepareScene(photo, (phase) => phases.push(phase), () => {});
  } catch (error) {
    console.log(JSON.stringify({ trace: scene.traceId, error: String(error?.message || error) }));
    services.dispose();
    continue;
  }
  const sceneMs = Date.now() - started;

  // Mirror the page: each ambiguous object is confirmed with its first candidate.
  const chosen = [];
  for (const card of cards.filter((item) => item.needsChoose)) {
    const row = card.chooseCandidates?.[0];
    if (!row) continue;
    const built = cardFromRow(row, { id: card.id, x: card.x, confidence: card.confidence }, row.edition || '');
    try { await services.prepareAudio(built); built.loadState = 'ready'; }
    catch { built.loadState = 'failed'; }
    chosen.push(built);
  }

  const final = [...cards.filter((card) => !card.needsChoose), ...chosen]
    .sort((a, b) => (Number(a.x) || 0) - (Number(b.x) || 0));

  console.log(JSON.stringify({ trace: scene.traceId, objects: final.length, sceneMs,
    modelCalls: calls(), phases,
    ready: final.filter((card) => card.loadState === 'ready').length,
    failed: final.filter((card) => card.loadState !== 'ready').length }));
  for (const card of final) {
    console.log('   ', [card.japanese, card.reading, card.romaji, card.partOfSpeech || card.posZh || '-',
      card.chinese, card.dictionaryStatus, card.loadState].join(' | '));
  }
  services.dispose();
}

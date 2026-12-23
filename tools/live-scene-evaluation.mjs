// Synthetic scenes + real HTTP models/services. This deliberately does NOT
// claim to emulate the glasses camera, Bluetooth transport or actual speaker.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname, extname } from 'node:path';
import { loadEnvFile } from 'node:process';
import config from '../config.js';
import { createServices } from '../modules/services.js';
import { createRemoteDictionary } from '../modules/remote-dictionary.js';
import { speechVerificationEndpoint } from '../modules/speech-protocol.js';
import { percentile } from './live-service-utils.mjs';
import { recordModelAttempt } from './model-attempt.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const manifestPath = resolve(option('--manifest', 'evaluation/synthetic-scenes-v1/manifest.json'));
const output = resolve(option('--output', 'output/synthetic-evaluation-0.8.0'));
const origin = option('--origin', 'https://os.modverify.cn');
const model = option('--model', 'qwen3-vl-plus');
const maxScenes = Number(option('--max', '10'));
const offset = Number(option('--offset', '0'));
const passes = Number(option('--passes', '2'));
if (!Number.isInteger(offset) || offset < 0 || offset > 20 || !Number.isInteger(maxScenes) || maxScenes < 1 || maxScenes > 20 ||
  ![1, 2].includes(passes)) throw new Error('Bounded run: --max 1..20 and --passes 1..2');
loadEnvFile(resolve('speech-service/.env'));
const key = process.env.DASHSCOPE_API_KEY;
if (!key) throw new Error('Local DASHSCOPE_API_KEY configuration required');
const endpoint = speechVerificationEndpoint({ region: process.env.DASHSCOPE_REGION, apiHost: process.env.DASHSCOPE_API_HOST });
const manifest = JSON.parse(await readFile(manifestPath));
const scenes = (manifest.scenes || manifest.images).slice(offset, offset + maxScenes);
const info = JSON.parse(await readFile('assets/dictionary/manifest.json'));
await mkdir(output, { recursive: true });
let activeRun;
let calls = 0;
globalThis.LanguageModel = {
  async availability() { return 'available'; },
  async create({ initialPrompts }) {
    const history = [...initialPrompts];
    let controller;
    let destroyed = false;
    return {
      async prompt(input) {
        if (destroyed) throw new Error('Model session closed');
        if (++calls > maxScenes * passes * 3) throw new Error('Evaluation call budget exceeded');
        history.push(...(typeof input === 'string' ? [{ role: 'user', content: input }] : input));
        controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 45000);
        try {
          return await recordModelAttempt(activeRun.modelRequests, async (attempt) => {
          const response = await fetch(endpoint, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
            body: JSON.stringify({ model, messages: history, stream: false, temperature: 0, max_tokens: 3500,
              enable_thinking: false }), signal: controller.signal,
          });
          attempt.httpStatus = response.status;
          if (!response.ok) throw new Error(`VISION_HTTP_${response.status}`);
          const data = await response.json();
          const content = data.choices?.[0]?.message?.content;
          if (typeof content !== 'string' || content.length > 100000) throw new Error('VISION_RESPONSE_FORMAT');
          history.push({ role: 'assistant', content });
          attempt.usage = data.usage ? { promptTokens: data.usage.prompt_tokens, completionTokens: data.usage.completion_tokens } : null;
          return content;
          });
        } finally { clearTimeout(timer); }
      },
      destroy() { destroyed = true; controller?.abort(); },
    };
  },
};
const clips = {};
for (const [kana, file] of [
  ['もにたー','assets/pronunciations/monitor.wav'], ['がめん','assets/pronunciations/screen.wav'],
  ['つくえ','assets/pronunciations/desk.wav'], ['かべ','assets/pronunciations/wall.wav'],
  ['ほん','assets/pronunciations/book.wav'], ['きーぼーど','assets/speech/word-keyboard.wav'],
]) clips[`Japanese:${kana}`] = new Blob([await readFile(file)]);
const records = [];
async function save() {
  const finished = records.filter((run) => run.outcome === 'complete');
  await writeFile(resolve(output, 'report.json'), JSON.stringify({
    schema: 1, kind: 'synthetic-real-model', generatedAt: new Date().toISOString(), model,
    scope: 'Generated scenes; real Qwen HTTP model and application pipeline. Not the Studio host model, physical glasses, human truth or human pronunciation certification.',
    source: 'https://help.aliyun.com/zh/model-studio/qwen-vl-compatible-with-openai',
    imagesManifest: manifestPath, total: records.length, complete: finished.length,
    completeP50Ms: percentile(finished.map((row) => row.elapsedMs), .5),
    completeP95Ms: percentile(finished.map((row) => row.elapsedMs), .95), records,
  }, null, 2));
}
for (const scene of scenes) {
  const file = resolve(dirname(manifestPath), scene.file);
  if (!file.startsWith(dirname(manifestPath) + '/')) throw new Error('Image outside dataset');
  const bytes = await readFile(file);
  const mimeType = /\.jpe?g$/i.test(extname(file)) ? 'image/jpeg' : 'image/png';
  const dictionary = createRemoteDictionary({ endpoint: origin + '/v1/lookup', info, timeoutMs: 8000 });
  const device = { arrayBufferToBase64: (buffer) => Buffer.from(buffer).toString('base64'),
    media: { createCameraContext: () => ({ takePhoto: async () => ({
      data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), mimeType,
    }) }) } };
  const service = createServices({ ...config, speechProvider: 'server', bailianSpeech: {},
    speechEndpoint: origin + '/v1/speech', metricsEndpoint: '', pronunciationClips: clips,
    dictionary, preparationConcurrency: 2, wordPreparationTimeoutMs: 25000,
    onExperienceMetric(event) { activeRun.events.push(event); },
  }, device);
  for (let pass = 0; pass < passes; pass++) {
    activeRun = { id: `${scene.id}-${pass + 1}`, sceneId: scene.id, pass: pass + 1,
      clientCache: pass ? 'same-instance-reuse' : 'new-instance', serverCache: 'mixed-known-prewarmed-and-new',
      events: [], modelRequests: [], cards: [], outcome: 'error', humanReview: 'pending' };
    const started = performance.now();
    try {
      const photo = await service.capture();
      activeRun.cards = await service.prepareScene(photo, undefined, (cards) => { activeRun.cards = cards; });
      activeRun.outcome = activeRun.events.findLast((event) => event.event === 'finish')?.outcome || 'unknown';
    } catch (error) {
      activeRun.error = /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'PIPELINE_FAILED_OR_TIMED_OUT';
    }
    activeRun.elapsedMs = Math.round(performance.now() - started);
    activeRun.total = activeRun.cards.length;
    activeRun.ready = activeRun.cards.filter((card) => card.loadState === 'ready').length;
    records.push(activeRun);
    await save();
    console.log(JSON.stringify({ scene: scene.id, pass: pass + 1, outcome: activeRun.outcome,
      total: activeRun.total, ready: activeRun.ready, elapsedMs: activeRun.elapsedMs, modelRequests: activeRun.modelRequests.length }));
    await new Promise((done) => setTimeout(done, 1000));
  }
  service.dispose();
}

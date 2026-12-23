import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { synthesizeJapanese, speechEndpoint } from '../speech-service/provider.mjs';
import { readPcmWav } from '../speech-service/wav.mjs';
import { createBailianSpeech } from '../modules/bailian-speech.js';

const settings = {
  apiKey: process.env.DASHSCOPE_API_KEY || '',
  region: process.env.DASHSCOPE_REGION || 'cn',
  apiHost: process.env.DASHSCOPE_API_HOST || '',
  model: process.env.TTS_MODEL || 'qwen3-tts-flash',
  voice: process.env.TTS_VOICE || 'Cherry',
};
const direct = process.argv.includes('--direct');
const directory = resolve(import.meta.dirname, direct ? '../output/speech-direct-test' : '../output/speech-test');
const requests = [];
const request = async (url, options = {}) => {
  const response = await fetch(url, options);
  if (options.method === 'POST') {
    const input = JSON.parse(options.body).input;
    const record = { language: input.language_type, status: response.status };
    if (!response.ok) {
      const body = await response.clone().json().catch(() => ({}));
      record.code = String(body.code || '').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 80);
    }
    requests.push(record);
    console.log(JSON.stringify({ synthesis: record }));
  }
  return response;
};

try {
  if (!settings.apiKey.trim()) throw new Error('请先填写 speech-service/.env 中的 DASHSCOPE_API_KEY。');
  speechEndpoint(settings);
  const client = direct ? createBailianSpeech(settings, request) : null;
  const synthesize = client ? (text) => client.synthesize(text) : (text) => synthesizeJapanese(text, settings, request);
  const start = performance.now();
  const japanese = await synthesize('りんご');
  await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, 'japanese-apple.wav'), japanese);
  const lesson = await synthesize('平假名：りんご。罗马音：ringo。近似中文读音：林果。');
  const audio = readPcmWav(lesson);
  await writeFile(resolve(directory, 'lesson-apple.wav'), lesson);
  const report = {
    mode: direct ? 'direct-client-module' : 'gateway-provider', model: settings.model, voice: settings.voice, requests,
    elapsedMs: Math.round(performance.now() - start),
    sampleRate: audio.sampleRate, channels: audio.channels, bits: audio.bits,
    durationSeconds: +(audio.pcm.length / audio.blockAlign / audio.sampleRate).toFixed(2),
    japaneseFile: resolve(directory, 'japanese-apple.wav'),
    lessonFile: resolve(directory, 'lesson-apple.wav'),
    scope: 'Real provider synthesis and PCM validation. Pronunciation requires listening; glasses playback is not verified.',
  };
  await writeFile(resolve(directory, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error(JSON.stringify({ error: error?.message || 'Speech check failed', requests }));
  process.exitCode = 1;
}

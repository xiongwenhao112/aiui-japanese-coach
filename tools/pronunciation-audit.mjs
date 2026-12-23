// Development-only real-provider audit. Never packaged into the agent.
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createBailianSpeech } from '../modules/bailian-speech.js';
import { speechEndpoint } from '../modules/speech-protocol.js';
import { readPcmWav } from '../modules/wav.js';

const settings = {
  apiKey: process.env.DASHSCOPE_API_KEY || '', region: process.env.DASHSCOPE_REGION || 'cn',
  apiHost: process.env.DASHSCOPE_API_HOST || '', model: process.env.TTS_MODEL || 'qwen3-tts-flash',
  voice: process.env.TTS_VOICE || 'Cherry',
};
const option = (name) => process.argv.find((argument) => argument.startsWith(`--${name}=`))?.slice(name.length + 3);
if (option('voice')) settings.voice = option('voice');
if (option('model')) settings.model = option('model');
settings.requestTimeoutMs = Number(option('request-timeout-ms') || 60000);
settings.timeoutMs = 180000;
const variant = (option('variant') || 'baseline').replace(/[^a-z0-9-]/gi, '');
const period = process.argv.includes('--period');
const orthography = process.argv.includes('--orthography');
const instruct = process.argv.includes('--instruct');
const directory = resolve(import.meta.dirname, '../output/pronunciation-audit', variant);
const asr = process.argv.includes('--asr');
const records = [
  { id: 'monitor', chinese: '显示器', japanese: 'モニター', reading: 'もにたー' },
  { id: 'screen', chinese: '屏幕', japanese: '画面', reading: 'がめん' },
  { id: 'desk', chinese: '书桌', japanese: '机', reading: 'つくえ' },
  { id: 'wall', chinese: '墙壁', japanese: '壁', reading: 'かべ' },
  { id: 'book', chinese: '书', japanese: '本', reading: 'ほん' },
].filter((record) => !option('only') || option('only').split(',').includes(record.id));
const requests = [];
const request = async (url, options) => {
  if (options.method === 'POST' && (period || orthography || instruct || option('text'))) {
    const body = JSON.parse(options.body);
    if (option('text')) body.input.text = option('text');
    if (orthography) body.input.text = records.find((record) => record.reading === body.input.text)?.japanese || body.input.text;
    if (period) body.input.text = body.input.text.replace(/。*$/, '') + '。';
    if (instruct) {
      body.input.instructions = '请仅用标准日语准确朗读给定text中的独立词语一次。不要补充句子、解释、寒暄或其他声音，读完立即结束。发音清晰自然。';
      body.input.optimize_instructions = false;
    }
    options = { ...options, body: JSON.stringify(body) };
  }
  const response = await fetch(url, options);
  if (options.method === 'POST') {
    const { input } = JSON.parse(options.body);
    requests.push({ text: input.text, language: input.language_type, status: response.status });
  }
  return response;
};

try {
  if (!settings.apiKey.trim()) throw new Error('语音密钥未配置。');
  const endpoint = new URL('/compatible-mode/v1/chat/completions', speechEndpoint(settings));
  const speech = createBailianSpeech(settings, request);
  await mkdir(directory, { recursive: true });
  for (const record of records) {
    const bytes = await speech.synthesize(record.reading);
    const wav = readPcmWav(bytes);
    record.durationSeconds = +(wav.pcm.length / wav.blockAlign / wav.sampleRate).toFixed(3);
    record.audioFile = resolve(directory, record.id + '.wav');
    await writeFile(record.audioFile, bytes);
    if (asr) {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'qwen3-asr-flash', messages: [{ role: 'user', content: [{
          type: 'input_audio', input_audio: { data: 'data:audio/wav;base64,' + Buffer.from(bytes).toString('base64') },
        }] }], stream: false, asr_options: { language: 'ja', enable_itn: false } }),
        signal: AbortSignal.timeout(60000),
      });
      record.asrStatus = response.status;
      if (response.ok) {
        const body = await response.json();
        record.automaticTranscript = body.choices?.[0]?.message?.content || '';
      } else await response.body?.cancel();
    }
    console.log(JSON.stringify(record));
    await writeFile(resolve(directory, 'report.json'), JSON.stringify({
      model: settings.model, voice: settings.voice, period, orthography, instruct, requests, records,
      scope: 'Real TTS request text, audio duration and optional automatic ASR; synthetic vocabulary audio only. Not a recording from physical glasses, and ASR is not human pronunciation review.',
    }, null, 2) + '\n');
  }
} catch (error) {
  console.error(JSON.stringify({ error: /[\u3400-\u9fff]/.test(error?.message || '') ? error.message : 'Pronunciation audit failed', requests }));
  process.exitCode = 1;
}

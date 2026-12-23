// Explicit real-provider diagnostic. Never packaged; no credentials/signed URLs in reports.
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { speechEndpoint, synthesisRequest, japaneseDurationLimit } from '../modules/speech-protocol.js';
import { readPcmWav, joinPcmWavs, MAX_AUDIO_BYTES } from '../modules/wav.js';
import { createBailianSpeech } from '../modules/bailian-speech.js';
import { createBundledDictionary } from '../modules/dictionary-assets.js';

const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const settings = { apiKey: process.env.DASHSCOPE_API_KEY, region: process.env.DASHSCOPE_REGION || 'cn',
  apiHost: process.env.DASHSCOPE_API_HOST || '', model: option('model') || process.env.TTS_MODEL || 'qwen3-tts-flash',
  voice: option('voice') || process.env.TTS_VOICE || 'Cherry' };
const mode = option('mode') || 'baseline';
if (!/^[a-z0-9-]+$/.test(mode)) throw new Error('Invalid audit name');
const records = [
  ['phone', 'スマートフォン', 'すまーとふぉん'], ['mobile', '携帯電話', 'けいたいでんわ'],
  ['fridge', '冷蔵庫', 'れいぞうこ'], ['toothbrush', '歯ブラシ', 'はぶらし'],
  ['tissue', 'ティッシュ', 'てぃっしゅ'], ['book', '本', 'ほん'], ['wall', '壁', 'かべ'],
  ['plant', '観葉植物', 'かんようしょくぶつ'], ['life', '生物', 'せいぶつ'],
  ['raw-food', '生物', 'なまもの'], ['screwdriver', 'ドライバー', 'どらいばー'],
  ['electromicroscope', '電子顕微鏡', 'でんしけんびきょう'],
].filter(([id]) => !option('only') || option('only').split(',').includes(id));
const repeats = Math.min(3, Math.max(1, Number(option('repeats') || 1)));
const directory = resolve(import.meta.dirname, '../output/speech-content', mode);
const reports = [];
const verificationCalls = [];
const dictionary = createBundledDictionary();
const verifiedSpeech = createBailianSpeech(settings, async (url, options) => {
  const response = await fetch(url, options);
  if (options.method === 'POST') {
    const payload = JSON.parse(options.body);
    const record = { kind: url.endsWith('/chat/completions') ? 'asr' : 'tts', status: response.status };
    if (record.kind === 'tts') record.text = payload.input.text;
    else if (response.ok) record.transcript = (await response.clone().json()).choices?.[0]?.message?.content;
    verificationCalls.push(record);
  }
  return response;
}, {}, dictionary);
await mkdir(directory, { recursive: true });
const endpoint = speechEndpoint(settings);
const asrEndpoint = new URL('/compatible-mode/v1/chat/completions', endpoint).href;
const requestJson = async (url, payload) => {
  const response = await fetch(url, { method: 'POST',
    headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(30000) });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`); }
  return response.json();
};
if (!settings.apiKey) throw new Error('Speech key not configured');
for (const [id, japanese, reading] of records) for (let attempt = 0; attempt < repeats; attempt++) {
  const record = { id, japanese, reading, attempt: attempt + 1, model: settings.model, voice: settings.voice };
  const started = Date.now();
  if (mode.startsWith('verified')) {
    const before = verificationCalls.length;
    try {
      const candidate = (await dictionary.lookup(japanese, reading, 64)).find((item) => item.reading === reading);
      const bytes = await verifiedSpeech.synthesize(reading, undefined, { japanese, reading, dictionaryStatus: 'matched',
        dictionaryCandidate: candidate?.key, dictionaryEntryId: candidate?.entryId, dictionarySense: candidate?.sense });
      const wav = readPcmWav(bytes);
      record.durationSeconds = wav.pcm.length / wav.blockAlign / wav.sampleRate;
      record.file = `${id}-${attempt + 1}.wav`;
      await writeFile(resolve(directory, record.file), bytes);
      record.passed = true;
    } catch (error) { record.passed = false; record.error = /[\u3400-\u9fff]/.test(error?.message || '') ? error.message : error?.name; }
    record.calls = verificationCalls.slice(before);
    record.totalMs = Date.now() - started;
    reports.push(record);
    console.log(JSON.stringify(record));
    await writeFile(resolve(directory, 'report.json'), JSON.stringify({
      scope: 'Actual app synthesis/content gate against real TTS and ASR. No physical glasses or human pronunciation certification.', reports,
    }, null, 2) + '\n');
    continue;
  }
  try {
    const payload = synthesisRequest({ text: reading, language: 'Japanese' }, settings, { japanese, reading, dictionaryStatus: 'matched' });
    if (mode.startsWith('instruct')) {
      payload.input.instructions = 'Speak only the exact Japanese word in text once, at a natural pace. Do not add a sentence, explanation, translation, greeting, or repeat the word. Stop immediately after the word.';
      payload.input.optimize_instructions = false;
    }
    record.text = payload.input.text;
    const result = await requestJson(endpoint, payload);
    const url = new URL(result.output?.audio?.url || 'about:blank');
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.endsWith('.aliyuncs.com') || url.username || url.password) throw new Error('Invalid audio URL');
    url.protocol = 'https:';
    const download = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!download.ok || Number(download.headers.get('Content-Length')) > MAX_AUDIO_BYTES) throw new Error('Audio download failed');
    const bytes = joinPcmWavs([new Uint8Array(await download.arrayBuffer())], 0);
    const wav = readPcmWav(bytes);
    record.durationSeconds = wav.pcm.length / wav.blockAlign / wav.sampleRate;
    record.durationLimit = japaneseDurationLimit(reading);
    record.acceptedByOldDurationCheck = record.durationSeconds <= record.durationLimit;
    record.synthesisMs = Date.now() - started;
    record.file = `${id}-${attempt + 1}.wav`;
    await writeFile(resolve(directory, record.file), bytes);
    if (process.argv.includes('--asr')) {
      const result = await requestJson(asrEndpoint, { model: 'qwen3-asr-flash',
        messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: {
          data: 'data:audio/wav;base64,' + Buffer.from(bytes).toString('base64') } }] }],
        stream: false, asr_options: { language: 'ja', enable_itn: false } });
      record.automaticTranscript = result.choices?.[0]?.message?.content;
    }
  } catch (error) { record.error = /^HTTP \d+$/.test(error?.message) ? error.message : error?.name || 'Failed'; }
  record.totalMs = Date.now() - started;
  reports.push(record);
  console.log(JSON.stringify(record));
  await writeFile(resolve(directory, 'report.json'), JSON.stringify({
    scope: 'Real TTS and optional automatic ASR. Not physical glasses recording or human pronunciation certification.', reports,
  }, null, 2) + '\n');
}

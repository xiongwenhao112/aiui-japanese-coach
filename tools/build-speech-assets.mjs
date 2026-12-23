// Explicit development command: generate reusable short clips once, never on glasses startup.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { WORDS } from '../modules/words.js';
import { speechEndpoint, synthesisRequest, japaneseDurationLimit } from '../modules/speech-protocol.js';
import { readPcmWav, joinPcmWavs, MAX_AUDIO_BYTES } from '../modules/wav.js';

const directory = resolve(import.meta.dirname, '../assets/speech');
const settings = { apiKey: process.env.DASHSCOPE_API_KEY || '', region: process.env.DASHSCOPE_REGION || 'cn',
  apiHost: process.env.DASHSCOPE_API_HOST || '', model: process.env.TTS_MODEL || 'qwen3-tts-flash', voice: process.env.TTS_VOICE || 'Cherry' };
const words = WORDS.filter(({ id }) => ['monitor', 'screen', 'desk', 'wall', 'book', 'keyboard'].includes(id));
const records = [
  ...[['label-kana', '平假名。'], ['label-romaji', '罗马音。'], ['label-hint', '近似中文读音。'], ['hint-missing', '暂缺']]
    .map(([id, text]) => ({ id, text, language: 'Chinese' })),
  ...words.map((word) => ({ id: `hint-${word.id}`, text: word.chinesePronunciation, language: 'Chinese' })),
  { id: 'word-keyboard', text: 'きーぼーど', language: 'Japanese' },
];
const manifestPath = resolve(directory, 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8').catch(() => '{"entries":[]}'));
manifest.scope = 'Generated from configured Qwen TTS. PCM, text and duration checked; not human pronunciation certification or glasses playback verification.';
await mkdir(directory, { recursive: true });
const generate = process.argv.includes('--generate');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
try {
  for (const record of records) {
    const file = record.id + '.wav';
    const previous = manifest.entries.find((item) => item.id === record.id && item.text === record.text && item.language === record.language);
    const cached = await readFile(resolve(directory, file)).catch(() => null);
    if (previous && cached && sha(cached) === previous.sha256) {
      readPcmWav(cached);
      console.log(JSON.stringify({ id: record.id, cached: true }));
      continue;
    }
    if (!generate) throw new Error(`缺少或损坏的音频：${record.id}`);
    if (!settings.apiKey.trim()) throw new Error('语音密钥未配置。');
    const started = Date.now();
    const response = await fetch(speechEndpoint(settings), {
      method: 'POST', headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': 'application/json', Connection: 'close' },
      body: JSON.stringify(synthesisRequest(record, settings)), signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`合成失败 HTTP ${response.status}`); }
    const result = await response.json();
    const synthesisMs = Date.now() - started;
    const url = new URL(result.output?.audio?.url || 'about:blank');
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.endsWith('.aliyuncs.com') || url.username || url.password) throw new Error('音频地址无效');
    url.protocol = 'https:';
    const download = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
    if (!download.ok || Number(download.headers.get('Content-Length')) > MAX_AUDIO_BYTES) { await download.body?.cancel(); throw new Error('音频下载失败'); }
    const raw = new Uint8Array(await download.arrayBuffer());
    if (raw.length > MAX_AUDIO_BYTES) throw new Error('音频过大');
    const bytes = joinPcmWavs([raw], 0);
    const wav = readPcmWav(bytes);
    const durationSeconds = wav.pcm.length / wav.blockAlign / wav.sampleRate;
    const limit = record.language === 'Japanese' ? japaneseDurationLimit(record.text) : Math.max(2, record.text.length * 0.6);
    if (!durationSeconds || durationSeconds > limit) throw new Error(`音频时长异常：${record.id}`);
    await writeFile(resolve(directory, file), bytes);
    const entry = { ...record, file, model: settings.model, voice: settings.voice, durationSeconds,
      synthesisMs, totalMs: Date.now() - started, sha256: sha(bytes) };
    manifest.entries = [...manifest.entries.filter((item) => item.id !== record.id), entry];
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    console.log(JSON.stringify(entry));
  }
  console.log('全部固定标签、六个常用词的谐音及键盘日语词音已校验。');
} catch (error) {
  // Raw transport errors can contain signed URLs; only expose the category.
  console.error(JSON.stringify({ error: /[\u3400-\u9fff]/.test(error?.message || '') ? error.message : error?.name || 'request-failed' }));
  process.exitCode = 1;
}

import { cp, mkdir, rm, readFile, writeFile, chmod } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { loadEnvFile } from 'node:process';
import config from '../config.js';
import { speechEndpoint } from '../modules/speech-protocol.js';
import { prepareDownloadCheck } from './download-check.mjs';
import { prepareCompactDictionary } from './compact-dictionary.mjs';
import { prepareOnlineDictionary } from './online-dictionary.mjs';

const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const deviceCheck = process.argv.includes('--device-check');
const compact = process.argv.includes('--compact');
const online = process.argv.includes('--online');
const direct = process.argv.includes('--direct');
const serverSpeech = !direct && (online || process.argv.includes('--server'));
const downloadCheck = deviceCheck || process.argv.includes('--download-check');
if ([compact, online, downloadCheck].filter(Boolean).length > 1) throw new Error('只能选择一种词典构建方式。');
if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error('构建版本号须为数字版本。');
// A current-code comparison must not overwrite the user's working old sample
// package or the full-dictionary artifact.
const studioName = online ? `dist/studio-online-${pkg.version}${direct ? '-personal' : ''}` : compact ? `dist/studio-compact-${pkg.version}` : deviceCheck ? `dist/studio-device-check-${pkg.version}`
  : downloadCheck ? 'dist/studio-download-check' : 'dist/studio-project';
const archiveName = online ? `dist/japanese-coach-${pkg.version}-online${direct ? '-personal' : ''}.aix` : compact ? `dist/japanese-coach-${pkg.version}-full-compact.aix` : deviceCheck ? `dist/japanese-coach-${pkg.version}-device-check.aix`
  : downloadCheck ? 'dist/japanese-coach-download-check.aix' : 'dist/japanese-coach.aix';
const studio = resolve(root, studioName);
const output = resolve(root, archiveName);
if (!serverSpeech) {
  try { loadEnvFile(resolve(root, 'speech-service/.env')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
const injectDirectKey = !serverSpeech && (direct || config.speechProvider === 'bailian');
const speech = {
  apiKey: (process.env.DASHSCOPE_API_KEY || '').trim(),
  region: process.env.DASHSCOPE_REGION || 'cn', apiHost: process.env.DASHSCOPE_API_HOST || '',
  model: process.env.TTS_MODEL || 'qwen3-tts-flash', voice: process.env.TTS_VOICE || 'Cherry',
};
if (injectDirectKey) {
  if (!speech.apiKey) throw new Error('请先填写 speech-service/.env 中的 DASHSCOPE_API_KEY，再构建直连测试包。');
  speechEndpoint(speech);
}
// This directory contains generated exports only, never user configuration.
await rm(studio, { recursive: true, force: true });
await mkdir(studio, { recursive: true });
for (const file of ['AGENTS.md', 'app.json', 'app.js', 'config.js', 'speech-config.js', 'pages', 'modules', 'assets', 'LICENSE', 'NOTICE']) {
  await cp(resolve(root, file), resolve(studio, file), { recursive: true });
}
// Authorized personal-device test package. Keep real credentials out of source,
// logs, fixture previews and Git; the generated package itself contains the key.
await writeFile(resolve(studio, 'speech-config.js'), `export default ${JSON.stringify(injectDirectKey ? speech : {})};\n`, { mode: 0o600 });
await chmod(resolve(studio, 'speech-config.js'), 0o600);
if (serverSpeech) {
  const endpoint = new URL(process.env.SPEECH_ENDPOINT || 'https://os.modverify.cn/v1/speech');
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('正式包需要不含凭据的 HTTPS 语音服务地址。');
  }
  const settings = { ...config, speechProvider: 'server', bailianSpeech: {},
    speechEndpoint: endpoint.href, speechToken: process.env.SPEECH_APP_TOKEN || '',
    audioEndpoint: new URL('/v1/audio', endpoint).href,
    lexiconEndpoint: new URL('/v1/resolve', endpoint).href,
    learnEndpoint: '', // Replaced by the versioned AI supplement + audio store.
    supplementEndpoint: new URL('/v1/supplements', endpoint).href,
    ...(process.env.DIAGNOSTIC_ENDPOINT ? { diagnosticEndpoint: process.env.DIAGNOSTIC_ENDPOINT } : {}),
    metricsEndpoint: new URL('/v1/experience', endpoint).href, appVersion: pkg.version,
    preparationConcurrency: 2, wordPreparationTimeoutMs: 25000, retryPreparationTimeoutMs: 35000 };
  await writeFile(resolve(studio, 'config.js'), `export default ${JSON.stringify(settings, null, 2)};\n`);
}
await writeFile(resolve(studio, 'package.json'), JSON.stringify({
  name: pkg.name, version: pkg.version, description: pkg.description, type: 'module', main: 'app.js',
}, null, 2));
const executable = resolve(root, 'node_modules/@yodaos-pkg/aix-cli/dist/cli.js');
if (compact) await prepareCompactDictionary(studio);
if (online) await prepareOnlineDictionary(studio, process.env.DICTIONARY_ENDPOINT || 'https://os.modverify.cn/v1/lookup');
if (serverSpeech) {
  const appPath = resolve(studio, 'app.json');
  const app = JSON.parse(await readFile(appPath));
  app.agentPrompt = app.agentPrompt
    .replace('眼镜联网音频请求仍串行', '眼镜以最多两路请求已核验音频服务，服务端全局限流排队')
    .replace('每个词音频最多10秒', '每个词音频最多25秒')
    .replace('动态语音仍直连百炼', '动态语音通过独立服务器合成、下载与核验，已核验词音持久缓存并复用，眼镜包不包含百炼凭据')
    .replace('点击只读一次所选平假名对应的日语词音', '点击只读一次所选平假名对应的日语词音；发音优先读取预置音频包，未覆盖的词才走服务端合成')
    .replace('进入学习后直接播放', '进入学习后直接播放；歧义以独立文本会话自动选义，完成分析仍无法确定的物品直接跳过');
  await writeFile(appPath, JSON.stringify(app, null, 2));
  const agentPath = resolve(studio, 'AGENTS.md');
  await writeFile(agentPath, (await readFile(agentPath, 'utf8'))
    .replace('语音仍通过已有百炼直连', '语音通过 /v1/speech 获取服务端已核验音频；首次合成后持久缓存，最多两路准备请求，单词25秒、整批45秒，失败单卡重试'));
  const exported = await import(pathToFileURL(resolve(studio, 'config.js')));
  if (exported.default.bailianSpeech?.apiKey || exported.default.speechProvider !== 'server' ||
      !/export default \{\};/.test(await readFile(resolve(studio, 'speech-config.js'), 'utf8'))) {
    throw new Error('正式包凭据隔离检查失败。');
  }
}
if (downloadCheck) {
  const info = await prepareDownloadCheck(studio);
  console.log(`资源下载联调版：${info.entries}个真实词典样本条目，完整词典保留在原工程和标准构建。`);
}
const result = spawnSync(process.execPath, [executable, 'pack', studio, '-o', output], { stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status || 1);
if (injectDirectKey) await chmod(output, 0o600);
console.log(`Studio 导入目录：${studioName}`);
if (injectDirectKey) console.log('百炼直连配置已写入个人设备测试包（未输出密钥）。');
if (serverSpeech) console.log('服务端语音正式包：未读取或注入百炼凭据。');

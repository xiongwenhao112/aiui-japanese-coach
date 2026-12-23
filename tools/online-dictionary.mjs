import { cp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export async function prepareOnlineDictionary(project, endpoint) {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw Error('请配置HTTPS词典接口。');
  const root = resolve(import.meta.dirname, '..');
  const source = JSON.parse(await readFile(resolve(root, 'assets/dictionary/manifest.json')));
  const info = Object.fromEntries(['name', 'edition', 'entries', 'readings', 'senses', 'surfaceKeys', 'license'].map((key) => [key, source[key]]));
  const assets = resolve(project, 'assets/dictionary');
  await rm(assets, { recursive: true, force: true }); await mkdir(assets, { recursive: true });
  for (const file of ['EDRDG-LICENCE.html', 'JMDICT-DOCUMENTATION.html', 'CC-BY-SA-4.0.txt']) await cp(resolve(root, 'assets/dictionary', file), resolve(assets, file));
  await writeFile(resolve(assets, 'manifest.json'), JSON.stringify({ ...info, remote: true, endpoint: url.href, files: {} }, null, 2));
  await rm(resolve(project, 'modules/dictionary-hot.js'), { force: true });
  await writeFile(resolve(project, 'modules/dictionary-assets.js'), `import wx from 'wx';\nimport { createRemoteDictionary } from './remote-dictionary.js';\nexport const dictionaryInfo=${JSON.stringify(info)};\nexport function createBundledDictionary(){return createRemoteDictionary({endpoint:${JSON.stringify(url.href)},info:dictionaryInfo},wx);}\n`);
  const page = resolve(project, 'pages/index/index.ink');
  const version = JSON.parse(await readFile(resolve(project, 'package.json'))).version;
  await writeFile(page, (await readFile(page, 'utf8'))
    .replace('词库随包提供；图片识别需要联网。', '完整词库在线查询；已查词可缓存。'));
  const appPath = resolve(project, 'app.json'); const app = JSON.parse(await readFile(appPath));
  app.agentPrompt = app.agentPrompt.replace('完整词典按需分块读取，所有词均经过同一索引查询', '完整词典部署于在线服务，批量查询并缓存结果，所有词使用同一检索规则') + ' 在线查词失败不能冒充词库未收录或AI补充；保留照片和已完成卡片，可点选重试。';
  await writeFile(appPath, JSON.stringify(app, null, 2));
  await writeFile(resolve(project, 'AGENTS.md'), `# 日语学习助手 · 在线完整词典\n\nVersion: ${version}\n\n${app.agentPrompt}\n\nEDRDG JMdict全部${info.entries}个词条位于用户服务器。客户端只保存来源元数据、许可与最多64项查询缓存。通过wx.request批量读取最多32项，八秒超时，取消时停止请求。词典故障不当作无候选；原照片和已确认词保留。语音仍通过已有百炼直连，照片模型仍使用AIUI宿主。以_blank打开全屏页面，页面内不启动语音命令或跟读录音。\n`);
}

// Build-only diagnostic variant. The full dictionary and normal build stay intact.
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { WORDS } from '../modules/words.js';
import { createBundledDictionary, dictionaryInfo } from '../modules/dictionary-assets.js';
import { dictionaryBucket, dictionaryKey } from '../modules/dictionary.js';
import { reviewedCandidate } from '../modules/dictionary-learning.js';

export async function prepareDownloadCheck(project) {
  const root = resolve(import.meta.dirname, '..');
  const dictionary = createBundledDictionary();
  const queries = new Set(WORDS.flatMap((word) => [word.japanese, word.reading, ...word.aliases])
    .filter((name) => /[\u3041-\u30fa]/.test(name) || WORDS.some((word) => word.japanese === name)));
  const ids = new Set();
  for (const query of queries) {
    for (const candidate of await dictionary.lookup(query, '', 10000)) ids.add(candidate.entryId);
  }
  const tables = { index: Array.from({ length: dictionaryInfo.buckets }, () => ({})),
    entries: Array.from({ length: dictionaryInfo.buckets }, () => ({})) };
  let readings = 0;
  let senses = 0;
  for (const id of ids) {
    const number = dictionaryBucket(id, dictionaryInfo.buckets);
    const module = await import(pathToFileURL(resolve(root, `assets/dictionary/entries-${String(number).padStart(3, '0')}.js`)));
    const entry = module.default()[id];
    assert(entry, `Missing source entry ${id}`);
    tables.entries[number][id] = entry;
    for (const form of new Set([...entry.k, ...entry.r].map(([name]) => dictionaryKey(name)))) {
      (tables.index[dictionaryBucket(form, dictionaryInfo.buckets)][form] ||= []).push(Number(id));
    }
    readings += entry.r.length;
    senses += entry.s.length;
  }
  const info = { ...dictionaryInfo, scope: 'download-check', fullEntries: dictionaryInfo.entries,
    entries: ids.size, readings, senses,
    surfaceKeys: tables.index.reduce((count, shard) => count + Object.keys(shard).length, 0) };
  const assets = resolve(project, 'assets/dictionary');
  await rm(assets, { recursive: true, force: true });
  await mkdir(assets, { recursive: true });
  for (const name of ['EDRDG-LICENCE.html', 'JMDICT-DOCUMENTATION.html', 'CC-BY-SA-4.0.txt']) {
    await cp(resolve(root, 'assets/dictionary', name), resolve(assets, name));
  }
  const content = `// EDRDG JMdict sample for resource-download diagnosis; CC BY-SA 4.0.\nexport default function read() { return JSON.parse(${JSON.stringify(JSON.stringify(tables))}); }\n`;
  await writeFile(resolve(assets, 'download-check.js'), content);
  await writeFile(resolve(assets, 'manifest.json'), JSON.stringify({ ...info, partial: true,
    purpose: 'Download comparison only; not a replacement for the full dictionary.', files: {
      'download-check.js': { bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') },
    } }, null, 2));
  await writeFile(resolve(project, 'modules/dictionary-assets.js'), `// Generated download-check variant; full source dictionary is untouched.\nimport { createDictionary } from './dictionary.js';\nimport read from '../assets/dictionary/download-check.js';\nexport const dictionaryInfo = ${JSON.stringify(info)};\nconst shards = read();\nexport function createBundledDictionary() {\n  return createDictionary(dictionaryInfo, async (group, number) => shards[group][number]);\n}\n`);
  const manifestPath = resolve(project, 'app.json');
  const app = JSON.parse(await readFile(manifestPath, 'utf8'));
  app.nativeVersion = pkgVersion(await readFile(resolve(project, 'package.json'), 'utf8'));
  app.agentDesc = '资源下载联调版：拍照生成最多十张日语词卡，点击听发音。';
  app.agentPrompt = app.agentPrompt.replace(/完整JMdict/g, 'JMdict常用词样本') +
    ` 当前为${app.nativeVersion}资源下载对照联调版，仅含常用词样本，其他词通过现有AI补充流程处理，不宣称完整词典。`;
  await writeFile(manifestPath, JSON.stringify(app, null, 2));
  const pkgPath = resolve(project, 'package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  pkg.version = app.nativeVersion;
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2));
  await writeFile(resolve(project, 'AGENTS.md'), `# 日语学习助手 · 资源下载联调版\n\nVersion: ${app.nativeVersion}\n\n${app.agentPrompt}\n\n本包用于对照排查资源获取失败，保留相机、词卡、词典优先与AI补充、百炼直连发音及镜腿操作。页面内不启动语音命令或录音。以_blank打开pages/index/index，等待用户主动拍照。词典只包含从完整JMdict抽取的常用词样本（${info.entries}条），来源页明确说明；数据保留原词形、读音、词义限制及CC BY-SA 4.0许可。此包并非完整词典版本。词卡来源必须区分词典与AI；无法确认时禁止发音。用户已授权的个人设备直连凭据由构建注入，禁止输出。\n`);
  const pagePath = resolve(project, 'pages/index/index.ink');
  const page = await readFile(pagePath, 'utf8');
  await writeFile(pagePath, page.replace(/<text class="brand-sub">[^<]*<\/text>/, `<text class="brand-sub">联调 · ${app.nativeVersion}</text>`)
    .replace('EDRDG · JMdict 日英词典', 'EDRDG · JMdict 常用词样本')
    .replace('词库随包提供；图片识别需要联网。', '常用词样本；其他词由AI补充。'));
  const notice = resolve(project, 'NOTICE');
  await writeFile(notice, (await readFile(notice, 'utf8')) +
    `\nDownload-check variant: ${info.entries} unmodified JMdict entries selected for common lessons from ${info.fullEntries} source entries; this package is a partial diagnostic sample.\n`);
  // Verify all edited lessons still have an actual dictionary sense match.
  const result = await import(pathToFileURL(resolve(project, 'modules/dictionary-assets.js')));
  const sample = result.createBundledDictionary();
  for (const word of WORDS) {
    assert(reviewedCandidate(word, await sample.lookup(word.japanese, word.reading)), `Missing reviewed lesson ${word.id}`);
  }
  return info;
}

function pkgVersion(source) { return JSON.parse(source).version; }

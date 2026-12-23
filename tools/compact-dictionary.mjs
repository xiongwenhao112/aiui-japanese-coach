import { readFile, writeFile, mkdir, rm, cp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

export async function prepareCompactDictionary(project) {
  const root = resolve(import.meta.dirname, '..');
  const work = resolve(root, 'output/dictionary-compression/source');
  const assets = resolve(project, 'assets/dictionary');
  await mkdir(work, { recursive: true });
  const original = JSON.parse(await readFile(resolve(root, 'assets/dictionary/manifest.json'), 'utf8'));
  await writeFile(resolve(work, 'info.json'), JSON.stringify(original));
  for (const group of ['index', 'entries']) {
    const all = {};
    for (let n = 0; n < original.buckets; n++) Object.assign(all,
      (await import(`../assets/dictionary/${group}-${String(n).padStart(3, '0')}.js`)).default());
    const keys = Object.keys(all).sort((a, b) => group === 'entries' ? Number(a) - Number(b) : a < b ? -1 : a > b ? 1 : 0);
    const rows = keys.map((key) => group === 'index' ? [key, all[key]] : [Number(key), all[key].k, all[key].r, all[key].s]);
    await writeFile(resolve(work, `${group}.json`), JSON.stringify(rows));
  }
  // Only replace generated export resources; canonical source data is untouched.
  await rm(assets, { recursive: true, force: true });
  const result = spawnSync('python3', [resolve(root, 'tools/compress-dictionary.py'), work, assets], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error('完整词典压缩失败。');
  for (const file of ['EDRDG-LICENCE.html', 'JMDICT-DOCUMENTATION.html', 'CC-BY-SA-4.0.txt'])
    await cp(resolve(root, 'assets/dictionary', file), resolve(assets, file));
  const info = JSON.parse(await readFile(resolve(assets, 'manifest.json'), 'utf8'));
  const publicInfo = Object.fromEntries(Object.entries(info).filter(([key]) => !['files', 'uncompressedBytes'].includes(key)));
  const imports = ['index', 'entries'].map((group) => `${group}: [${info.ranges[group].map((_, n) =>
    `() => import('../assets/dictionary/${group}-${String(n).padStart(3, '0')}.js')`).join(',')}]`);
  await writeFile(resolve(project, 'modules/dictionary-assets.js'), `import { createCompactDictionary } from './compact-dictionary.js';\nexport const dictionaryInfo = ${JSON.stringify(publicInfo)};\nconst loaders = {${imports.join(',')}};\nexport function createBundledDictionary() { return createCompactDictionary(dictionaryInfo, loaders); }\n`);
  const page = resolve(project, 'pages/index/index.ink');
  await writeFile(page, (await readFile(page, 'utf8')).replace(/<text class="brand-sub">[^<]*<\/text>/, `<text class="brand-sub">全量压缩 · ${JSON.parse(await readFile(resolve(project, 'package.json'))).version}</text>`));
  // The old hot-query cache is redundant: all queries use the same full index.
  await rm(resolve(project, 'modules/dictionary-hot.js'), { force: true });
  return info;
}

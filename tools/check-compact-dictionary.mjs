import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createCompactDictionary, findDictionaryIds } from '../modules/compact-dictionary.js';
import { pathToFileURL } from 'node:url';
import { createBundledDictionary } from '../modules/dictionary-assets.js';

const project = resolve(process.argv[2] || 'dist/studio-compact-0.4.1');
const base = resolve(project, 'assets/dictionary');
const info = JSON.parse(await readFile(resolve(base, 'manifest.json')));
const source = JSON.parse(await readFile(new URL('../assets/dictionary/manifest.json', import.meta.url)));
for (const key of ['entries', 'readings', 'senses', 'surfaceKeys', 'edition']) assert.equal(info[key], source[key], key);
assert.equal(info.partial, undefined);
let checkedEntries = 0; let checkedKeys = 0; let maxDecodeMs = 0;
for (const group of ['index', 'entries']) {
  const expected = {};
  for (let i = 0; i < source.buckets; i++) Object.assign(expected,
    (await import(`../assets/dictionary/${group}-${String(i).padStart(3, '0')}.js`)).default());
  const seen = new Set();
  for (let i = 0; i < info.ranges[group].length; i++) {
    const name = `${group}-${String(i).padStart(3, '0')}.js`;
    const started = performance.now();
    const decoded = (await import(pathToFileURL(resolve(base, name)))).default;
    assert.equal(createHash('sha256').update(decoded).digest('hex'), info.files[name].sha256);
    assert.equal(Buffer.byteLength(decoded), info.files[name].rawBytes);
    const rows = group === 'index' ? decoded.trimEnd().split('\n').map((line) => {
      const tab = line.indexOf('\t'); return [line.slice(0, tab), JSON.parse(line.slice(tab + 1))];
    }) : Object.entries(JSON.parse(decoded));
    maxDecodeMs = Math.max(maxDecodeMs, performance.now() - started);
    assert.equal(rows[0][0], String(info.ranges[group][i]));
    assert.equal(rows.length, info.files[name].rows);
    for (const row of rows) {
      const key = String(row[0]);
      assert(!seen.has(key)); seen.add(key);
      assert.deepEqual(row[1], expected[key], key);
      if (group === 'index') assert.deepEqual(findDictionaryIds(decoded, key), expected[key], `lookup ${key}`);
    }
  }
  assert.equal(seen.size, Object.keys(expected).length);
  if (group === 'entries') checkedEntries = seen.size; else checkedKeys = seen.size;
}
const loaders = Object.fromEntries(['index', 'entries'].map((group) => [group, info.ranges[group].map((_, n) =>
  () => import(pathToFileURL(resolve(base, `${group}-${String(n).padStart(3, '0')}.js`))))]));
const full = createBundledDictionary();
const compact = createCompactDictionary(info, loaders);
const queries = ['キーボード', '冷蔵庫', '生物', 'マウス', 'ティッシュ', 'ねじ', '観葉植物', 'れいぞうこ', '龠', '架空の物体あいうえお'];
const times = [];
for (const query of queries) {
  const started = performance.now();
  assert.deepEqual(await compact.lookup(query, '', 1000), await full.lookup(query, '', 1000), query);
  times.push({ query, ms: Math.round(performance.now() - started) });
}
assert(compact.stats().cachedShards <= 4);
const report = { checkedEntries, checkedKeys, checkedIndexLookups: checkedKeys, fieldsIdentical: true,
  compressedBytes: Object.values(info.files).reduce((sum, value) => sum + value.compressedBytes, 0),
  maxDecodeMs: Math.round(maxDecodeMs), queryTimings: times,
  scope: 'Every source record and index association compared, and every index key searched with the actual runtime binary search. Timings are desktop Node, not glasses. No live model calls.' };
await writeFile(new URL('../output/dictionary-compression/verified.json', import.meta.url), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));

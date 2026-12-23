import { readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createRemoteDictionary } from '../modules/remote-dictionary.js';
import { createBundledDictionary, dictionaryInfo } from '../modules/dictionary-assets.js';
const origin = 'https://os.modverify.cn';
const remote = createRemoteDictionary({ endpoint: origin + '/v1/lookup', info: dictionaryInfo });
const local = createBundledDictionary();
const names = ['キーボード','歯ブラシ','ティッシュ','缶','カップ','冷蔵庫','電子レンジ','生物','マウス','架空の物体あいうえお',
  '本','机','モニター','画面','壁','自転車','観葉植物','ねじ','龠','𠮷'];
const started = performance.now();
const values = await Promise.all(names.map((name) => remote.lookup(name, '', 48)));
const elapsed = Math.round(performance.now() - started);
for (const [index, name] of names.entries()) assert.deepEqual(values[index], await local.lookup(name, '', 48), name);
assert.equal(remote.stats().requests, 1);
await remote.lookup(names[0], '', 48); assert.equal(remote.stats().requests, 1);
const fetchOptions = { signal: AbortSignal.timeout(15000) };
const health = await (await fetch(origin + '/health', fetchOptions)).json();
assert.equal(health.entries, 218927);
const codes = {};
for (const path of ['/.env','/speech-config.js','/assets/dictionary/entries-000.js']) {
  codes[path] = (await fetch(origin + path, { signal: AbortSignal.timeout(15000) })).status;
  assert.equal(codes[path], 404);
}
const invalid = await fetch(origin + '/v1/lookup', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ queries: [] }), signal: AbortSignal.timeout(15000) });
assert.equal(invalid.status, 400);
const report = { origin, health, queries: names.length, candidates: values.map((items, i) => ({ name: names[i], count: items.length })),
  responseMatchesFullSource: true, batchRequests: remote.stats().requests, firstBatchMs: elapsed, invalidRequestStatus: invalid.status,
  privatePaths: codes, scope: 'Live HTTPS service and actual client adapter; compared with original full dictionary. Not physical glasses latency or vision accuracy.' };
await writeFile(new URL('../output/online-dictionary/live-check.json', import.meta.url), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));

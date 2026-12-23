import { createDictionaryServer } from '../dictionary-service/server.mjs';
import { openDictionaryStore } from '../dictionary-service/store.mjs';
import assert from 'node:assert/strict';
const dictionary = await openDictionaryStore();
const server = createDictionaryServer(dictionary);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const post = (body) => fetch(base + '/v1/lookup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
try {
  assert.equal((await (await fetch(base + '/health')).json()).entries, 218927);
  const names = ['冷蔵庫','キーボード','歯ブラシ','ティッシュ','缶','生物','マウス','ねじ','龠','架空の物体あいうえお'];
  const result = await post({ queries: names.map((japanese, i) => ({ id: String(i), japanese, reading: '', limit: 48 })) });
  assert.equal(result.status, 200); const data = await result.json();
  for (const [i, name] of names.entries()) assert.deepEqual(data.results[i].candidates, await dictionary.lookup(name, '', 48));
  for (const body of [{ queries: [] }, { queries: Array(33).fill({}) }, { queries: [{ id:'0', japanese:'本', reading:'', limit:1000 }] }]) assert.equal((await post(body)).status, 400);
  assert.equal((await post({ queries: [], padding: 'x'.repeat(26000) })).status, 413);
  assert.equal((await fetch(base + '/.env')).status, 404);
  assert.equal((await fetch(base + '/speech-config.js')).status, 404);
  console.log('Full online dictionary: health, ten lookups, ambiguity, missing word, validation, size limit and secret paths passed.');
} finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }

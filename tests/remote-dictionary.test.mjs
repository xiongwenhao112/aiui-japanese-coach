import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRemoteDictionary } from '../modules/remote-dictionary.js';
import { verifyLearningCards } from '../modules/dictionary-learning.js';
import { realDictionary, dictionaryInfo } from './dictionary-fixture.mjs';
const settings = { endpoint: 'https://dictionary.example.test/v1/lookup', info: dictionaryInfo };
const full = realDictionary();
const response = async (queries) => ({ apiVersion: 1, dictionary: dictionaryInfo,
  results: await Promise.all(queries.map(async (query) => ({ id: query.id, candidates: await full.lookup(query.japanese, query.reading, query.limit) }))) });

test('invalidating one word removes persisted results without cancelling other lookups', async () => {
  const storage = new Map();
  let hold = false, waiting, aborted = 0;
  const api = { getStorageSync: (key) => storage.get(key), setStorageSync: (key, data) => storage.set(key, data),
    request(options) {
      const complete = () => response(JSON.parse(options.data).queries).then((data) => options.success({ statusCode: 200, data }));
      if (hold) waiting = complete; else complete();
      return { abort() { aborted++; } };
    } };
  const remote = createRemoteDictionary(settings, api);
  await remote.lookup('本');
  hold = true;
  const other = remote.lookup('机');
  await new Promise((resolve) => setTimeout(resolve, 20));
  remote.invalidate('本');
  assert.equal(aborted, 0);
  assert.equal([...storage.values()][0].items.length, 0);
  await waiting(); assert((await other).length > 0);
  assert.equal(remote.stats().cachedLookups, 1);
});

test('cancelling before the first lookup works with Ink timer argument validation', (context) => {
  const original = globalThis.clearTimeout;
  context.mock.method(globalThis, 'clearTimeout', (handle) => { assert.notEqual(handle, undefined); return original(handle); });
  const remote = createRemoteDictionary(settings, {});
  remote.cancel(); remote.clear();
  assert.equal(remote.stats().pendingLookups, 0);
});

test('ten uncached names share one native request and preserve full dictionary semantics', async () => {
  const calls = [];
  const remote = createRemoteDictionary(settings, { request(options) {
    calls.push(options);
    response(JSON.parse(options.data).queries).then((data) => options.success({ statusCode: 200, data }));
    return { abort() {} };
  } });
  const queries = ['冷蔵庫', '電子レンジ', '自転車', '鼻', 'ヘッドホン', '生物', 'マウス', 'ねじ', '龠', '架空の物体あいうえお'];
  const results = await Promise.all(queries.map((query) => remote.lookup(query, '', 48)));
  assert.equal(calls.length, 1); assert.equal(JSON.parse(calls[0].data).queries.length, 10);
  assert.equal(calls[0].responseType, 'text'); assert.equal(calls[0].dataType, 'json');
  for (const [index, query] of queries.entries()) assert.deepEqual(results[index], await full.lookup(query, '', 48));
  await remote.lookup('冷蔵庫', '', 48); assert.equal(calls.length, 1);
  results[0][0].reading = 'wrong';
  assert.notEqual((await remote.lookup('冷蔵庫', '', 48))[0].reading, 'wrong');
});

test('recent queries survive app recreation; expired entries do not mask outages', async () => {
  const storage = new Map(); let calls = 0;
  const api = { getStorageSync: (key) => storage.get(key), setStorageSync: (key, data) => storage.set(key, data),
    request(options) { calls++; response(JSON.parse(options.data).queries).then((data) => options.success({ statusCode: 200, data })); return { abort() {} }; } };
  const first = createRemoteDictionary(settings, api);
  const expected = await first.lookup('キーボード');
  const second = createRemoteDictionary(settings, api);
  assert.deepEqual(await second.lookup('キーボード'), expected); assert.equal(calls, 1);
  for (const saved of storage.values()) for (const [, item] of saved.items) item.expires = 0;
  const third = createRemoteDictionary(settings, { ...api, request(options) { options.fail({ errMsg: 'private diagnostic' }); return { abort() {} }; } });
  await assert.rejects(third.lookup('キーボード'), { name: 'DictionaryUnavailable', code: 'network' });
});

test('timeout settles even if a device ignores abort, and late success cannot cache', async () => {
  let options; let aborted = 0;
  const remote = createRemoteDictionary({ ...settings, timeoutMs: 20 }, { request(value) { options = value; return { abort() { aborted++; } }; } });
  await assert.rejects(remote.lookup('本'), { code: 'timeout' });
  assert.equal(aborted, 1);
  options.success({ statusCode: 200, data: await response(JSON.parse(options.data).queries) });
  assert.equal(remote.stats().cachedLookups, 0);
});

test('cancelled requests cannot attach to or overwrite a new lookup', async () => {
  const operations = [];
  const remote = createRemoteDictionary(settings, { request(options) { operations.push(options); return { abort() {} }; } });
  const old = remote.lookup('本'); const stopped = assert.rejects(old, { code: 'cancelled' });
  await new Promise((resolve) => setTimeout(resolve, 20)); remote.cancel(); await stopped;
  const next = remote.lookup('本');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(operations.length, 2);
  operations[0].success({ statusCode: 200, data: await response(JSON.parse(operations[0].data).queries) });
  operations[1].success({ statusCode: 200, data: await response(JSON.parse(operations[1].data).queries) });
  assert((await next).some((item) => item.reading === 'ほん'));
});

test('malformed or missing server results are errors, never empty dictionary matches', async () => {
  for (const data of [{}, { apiVersion: 1, dictionary: dictionaryInfo, results: [] },
    { apiVersion: 1, dictionary: dictionaryInfo, results: [{ id: '0', candidates: [{ key: 'forged' }] }] }]) {
    const remote = createRemoteDictionary(settings, { request(options) { options.success({ statusCode: 200, data }); return { abort() {} }; } });
    await assert.rejects(remote.lookup('本'), { code: 'format' });
    assert.equal(remote.stats().cachedLookups, 0);
  }
});

test('dictionary outage keeps matched cards and retryable drafts without asking AI to invent entries', async () => {
  let selections = 0;
  const dictionary = { info: dictionaryInfo, async lookup(name, reading, limit) {
    if (name === '本') return full.lookup(name, reading, limit);
    const error = new Error('在线查词连接失败，请检查网络后重试。'); error.name = 'DictionaryUnavailable'; throw error;
  } };
  const cards = await verifyLearningCards([
    { id: 'book', japanese: '本', chinese: '书', reading: 'ほん', x: 0 },
    { id: 'new', japanese: '冷蔵庫', chinese: '冰箱', reading: 'れいぞうこ', x: 1 },
  ], dictionary, async () => { selections++; return { choices: [] }; });
  assert.equal(cards[0].dictionaryStatus, 'matched');
  assert.equal(cards[1].dictionaryStatus, 'uncertain');
  assert.equal(cards[1].verificationIssue, 'dictionary-network');
  assert.equal(cards[1].reading, '待核对'); assert.equal(selections, 0);
});

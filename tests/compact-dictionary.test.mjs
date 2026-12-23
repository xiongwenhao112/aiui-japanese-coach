import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCompactDictionary } from '../modules/compact-dictionary.js';

const entry = (word, reading) => ({ k: [[word, true, []]], r: [[reading, [], false, true, []]],
  s: [[[], [], ['n'], ['fixture'], [], []]] });

test('range lookup keeps boundaries, non-BMP forms and missing words separate', async () => {
  const rows = [['あ', [1]], ['か', [10]], ['ん', [20]], ['𠮷', [30]]];
  const calls = [];
  const dictionary = createCompactDictionary({ ranges: { index: ['あ', 'ん'], entries: [1, 20] } }, {
    index: [0, 1].map((n) => async () => { calls.push(`index:${n}`); return { default: rows.slice(n * 2, n * 2 + 2).map(([key, ids]) => `${key}\t${JSON.stringify(ids)}\n`).join('') }; }),
    entries: [0, 1].map((n) => async () => { calls.push(`entries:${n}`); return { default: JSON.stringify(n === 0
      ? { 1: entry('あ', 'あ'), 10: entry('か', 'か') } : { 20: entry('ん', 'ん'), 30: entry('𠮷', 'よし') }) }; }),
  });
  for (const [word, id] of rows) assert.equal((await dictionary.lookup(word))[0].entryId, String(id[0]));
  for (const missing of ['!', 'い', 'わ', '𠮸']) assert.deepEqual(await dictionary.lookup(missing), []);
  assert.deepEqual(calls, ['index:0', 'entries:0', 'index:1', 'entries:1']);
  assert.equal(dictionary.stats().cachedShards, 4);
});

test('a failed block does not poison subsequent queries or retries', async () => {
  let tries = 0;
  const dictionary = createCompactDictionary({ ranges: { index: ['あ'], entries: [1] } }, {
    index: [async () => { if (++tries === 1) throw new Error('load failed'); return { default: 'あ\t[1]\n' }; }],
    entries: [async () => ({ default: JSON.stringify({ 1: entry('あ', 'あ') }) })],
  });
  await assert.rejects(dictionary.lookup('あ'), /load failed/);
  assert.equal((await dictionary.lookup('あ'))[0].reading, 'あ');
  assert.equal(tries, 2);
  dictionary.clear();
  assert.equal(dictionary.stats().cachedShards, 0);
});

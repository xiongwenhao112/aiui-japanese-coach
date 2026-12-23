import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServices, Cancelled } from '../modules/services.js';
import { realDictionary } from './dictionary-fixture.mjs';
import config from '../config.js';

function host(context, prompt) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'LanguageModel');
  let destroyed = 0;
  globalThis.LanguageModel = { availability: async () => 'available', create: async () => ({
    prompt, destroy() { destroyed++; },
  }) };
  context.after(() => {
    if (original) Object.defineProperty(globalThis, 'LanguageModel', original); else delete globalThis.LanguageModel;
  });
  return () => destroyed;
}

test('capture identification performs image recognition then dictionary-constrained sense selection', async (context) => {
  const dictionary = realDictionary();
  const candidate = (await dictionary.lookup('冷蔵庫')).find((item) => /refrigerator/i.test(item.gloss));
  const calls = [];
  const destroyed = host(context, async (input) => {
    calls.push(input);
    if (calls.length === 1) return JSON.stringify({ objects: [{ japanese: '冷蔵庫', chinese: '冰箱',
      reading: 'wrong', visible: true, confidence: 0.99, x: 0.3 }] });
    return JSON.stringify({ choices: [{ objectId: 'detected-0', candidateKey: candidate.key, chinese: '冰箱',
      romaji: 'reizōko', chinesePronunciation: '雷奏阔', confidence: 0.99 }] });
  });
  const services = createServices({ ...config, dictionary }, {
    arrayBufferToBase64: (buffer) => Buffer.from(buffer).toString('base64'),
  });
  const phases = [];
  const [card] = await services.identify(new Blob(['photo'], { type: 'image/jpeg' }), (phase) => phases.push(phase));
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0].content[1].image_url.url, 'data:image/jpeg;base64,cGhvdG8=');
  assert.equal(typeof calls[1], 'string');
  assert(calls[1].includes(candidate.key));
  assert.deepEqual(phases, ['verifying']);
  assert.equal(card.dictionaryStatus, 'matched');
  assert.equal(card.reading, 'れいぞうこ');
  assert.equal(card.romaji, 'reizōko');
  assert.equal(destroyed(), 2);
  services.dispose();
  assert.equal(dictionary.stats().cachedShards, 0);
});

test('cancelling during dictionary lookup cannot start the second model request or return stale cards', async (context) => {
  let release;
  let entered;
  const pending = new Promise((resolve) => { entered = resolve; });
  let requests = 0;
  host(context, async () => { requests++; return JSON.stringify({ objects: [{ japanese: '冷蔵庫', chinese: '冰箱', visible: true, confidence: 0.99 }] }); });
  const services = createServices({ ...config, dictionary: { info: { edition: 'test' }, lookup: () => {
    entered(); return new Promise((resolve) => { release = resolve; });
  } } }, { arrayBufferToBase64: () => 'cGhvdG8=' });
  const result = services.identify(new Blob(['photo']));
  const rejected = assert.rejects(result, Cancelled);
  await pending;
  services.cancel();
  release([]);
  await rejected;
  assert.equal(requests, 1);
});

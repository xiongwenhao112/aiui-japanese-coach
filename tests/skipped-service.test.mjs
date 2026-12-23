import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServices } from '../modules/services.js';

const card = { id: 'detected-0', japanese: 'テストボックス', reading: 'てすとぼっくす', chinese: '测试盒',
  meaning: 'test box', objectDescription: '装物品的测试盒', lookupNames: [], dictionaryStatus: 'ai',
  visible: true, confidence: .8 };

test('incomplete AI evidence is terminal and never sent to audio persistence', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('unexpected'); });
  const services = createServices({ supplementEndpoint: 'https://example.test/v1/supplements' });
  t.after(() => services.dispose());
  await assert.rejects(services.retryCard({ ...card, objectDescription: '' }), error => {
    assert.equal(error.code, 'INCOMPLETE_EVIDENCE');
    assert.equal(error.card.dictionaryStatus, 'skipped');
    assert.equal(error.card.verificationIssue, 'incomplete-evidence');
    return true;
  });
  assert.equal(requests, 0);
  assert.equal(services.isAudioReady(card), false);
});

test('a formal identity conflict still permits dictionary reloading, never audio-only retry', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 409 }));
  const services = createServices({ supplementEndpoint: 'https://example.test/v1/supplements' });
  t.after(() => services.dispose());
  await assert.rejects(services.retryCard(card), error => {
    assert.equal(error.card.dictionaryStatus, 'uncertain');
    assert.equal(error.card.verificationIssue, 'supplement-conflict');
    assert.equal(error.card.recognitionReading, card.reading);
    return true;
  });
});

test('actual text-only retry returns terminal skipped to page without starting audio', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'LanguageModel');
  let prompts = 0, destroyed = 0, requests = 0;
  globalThis.LanguageModel = { availability: async () => 'available', create: async () => ({
    prompt: async input => {
      prompts++; assert.equal(typeof input, 'string');
      return JSON.stringify({ choices: [{ objectId: card.id, source: 'unresolved', candidateKey: null }] });
    }, destroy() { destroyed++; },
  }) };
  t.after(() => previous ? Object.defineProperty(globalThis, 'LanguageModel', previous) : delete globalThis.LanguageModel);
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw Error('unexpected audio request'); });
  const services = createServices({ dictionary: { info: { edition: 'controlled-empty' }, lookup: async () => [] },
    supplementEndpoint: 'https://example.test/v1/supplements', verificationTimeoutMs: 1000 });
  t.after(() => services.dispose());
  const result = await services.retryCard({ ...card, dictionaryStatus: 'uncertain' });
  assert.equal(result.dictionaryStatus, 'skipped');
  assert.equal(result.id, card.id);
  assert.equal(prompts, 1);
  assert.equal(requests, 0);
  assert.equal(destroyed, 1);
});

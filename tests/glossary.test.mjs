import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openGlossary } from '../dictionary-service/glossary.mjs';
import { openDictionaryStore } from '../dictionary-service/store.mjs';
import { createDictionaryServer } from '../dictionary-service/server.mjs';
import { createRemoteDictionary } from '../modules/remote-dictionary.js';
import { verifyLearningCards } from '../modules/dictionary-learning.js';

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'aiui-glossary-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const glossary = await openGlossary(directory), dictionary = await openDictionaryStore();
  const candidate = (await dictionary.lookup('冷蔵庫', 'れいぞうこ', 48)).find((item) => /refrigerator/.test(item.gloss));
  const identity = { ...candidate, candidateKey: candidate.key, edition: dictionary.info.edition };
  return { directory, glossary, dictionary, candidate, identity };
}
const review = { chinese: '冰箱', reviewer: 'test-reviewer', reason: 'Test-only checked meaning' };

test('only an explicit review persists a meaning; feedback never alters shared answers', async (t) => {
  const { directory, glossary, candidate, identity } = await setup(t);
  assert.equal((await glossary.decorate([candidate], identity.edition))[0].reviewedChinese, undefined);
  const receipt = await glossary.feedback(identity, 'meaning');
  assert.equal(receipt.status, 'pending');
  assert.equal((await glossary.read()).revision, 0);
  await assert.rejects(async () => glossary.review('approve', identity, { chinese: '冰箱' }));
  await glossary.review('approve', identity, { ...review, feedbackId: receipt.id });
  const reopened = await openGlossary(directory), state = await reopened.read();
  assert.equal(state.revision, 1); assert.equal(state.feedback[0].status, 'resolved');
  assert.equal((await reopened.decorate([candidate], identity.edition))[0].reviewedChinese.text, '冰箱');
  assert.equal((await reopened.decorate([candidate], '2099-01-01'))[0].reviewedChinese, undefined);
  assert.equal((await reopened.decorate([{ ...candidate, sense: candidate.sense + 1 }], identity.edition))[0].reviewedChinese, undefined);
  await reopened.review('revoke', identity, { reviewer: 'test-reviewer', reason: 'Test revocation' });
  assert.equal((await reopened.read()).revision, 2);
  assert.equal((await reopened.decorate([candidate], identity.edition))[0].reviewedChinese, undefined);
});

test('concurrent writers preserve feedback and review; duplicate feedback aggregates without identity/photos', async (t) => {
  const { directory, glossary, identity } = await setup(t), other = await openGlossary(directory);
  await Promise.all([glossary.feedback(identity, 'meaning'), other.feedback(identity, 'meaning'),
    glossary.feedback(identity, 'pronunciation'), other.review('approve', identity, review)]);
  const state = await glossary.read();
  assert.equal(state.feedback.length, 2); assert.equal(state.feedback.find((row) => row.category === 'meaning').count, 2);
  assert.equal(state.revision, 1);
  assert.equal(/"(?:photo|image|userId|ip|token)"/.test(await readFile(join(directory, 'glossary.json'), 'utf8')), false);
});

test('feedback API enforces exact dictionary identity and strict payload; lookup supplies version probes', async (t) => {
  const { glossary, dictionary, identity, candidate } = await setup(t);
  const server = createDictionaryServer(dictionary, { glossary });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const payload = { candidateKey: candidate.key, reading: candidate.reading, edition: identity.edition, category: 'meaning' };
  assert.equal((await post('/v1/feedback', { ...payload, photo: 'forbidden' })).status, 400);
  assert.equal((await post('/v1/feedback', { ...payload, reading: 'あああ' })).status, 422);
  assert.equal((await post('/v1/feedback', { ...payload, edition: 'old' })).status, 409);
  assert.equal((await post('/v1/feedback', payload)).status, 202);
  await glossary.review('approve', identity, review);
  const probe = await (await post('/v1/lookup', { queries: [] })).json();
  assert.equal(probe.glossaryVersion, '1'); assert.deepEqual(probe.results, []);
  const lookup = await (await post('/v1/lookup', { queries: [{ id: '0', japanese: '冷蔵庫', reading: 'れいぞうこ', limit: 48 }] })).json();
  assert.equal(lookup.results[0].candidates[0].reviewedChinese.text, '冰箱');
});

test('approved Chinese overrides model text only after selected dictionary identity matches', async (t) => {
  const { glossary, dictionary, identity, candidate } = await setup(t);
  await glossary.review('approve', identity, review);
  const decorated = { info: dictionary.info, lookup: async () => glossary.decorate([candidate], identity.edition) };
  const [card] = await verifyLearningCards([{ id: 'fridge', japanese: '冷蔵庫', reading: 'れいぞうこ', chinese: '错误翻译', meaning: 'refrigerator', visible: true, confidence: 0.99, x: 0 }], decorated, () => { throw Error('Unneeded model call'); });
  assert.equal(card.chinese, '冰箱'); assert.equal(card.chineseSource, 'reviewed');
  assert.equal(card.dictionaryCandidate, candidate.key); assert.equal(card.reading, 'れいぞうこ');
});

test('client revalidates cached/persisted glosses and removes revoked meaning before reuse', async (t) => {
  const { glossary, dictionary, identity, candidate } = await setup(t);
  await glossary.review('approve', identity, review);
  const storage = new Map(), requests = [];
  let fail = false;
  const api = { getStorageSync: (key) => storage.get(key), setStorageSync: (key, value) => storage.set(key, value), request(options) {
    const data = JSON.parse(options.data); requests.push(data);
    if (fail) { options.fail({}); return { abort() {} }; }
    (async () => { const state = await glossary.read(); options.success({ statusCode: 200, data: { apiVersion: 1, dictionary: dictionary.info, glossaryVersion: String(state.revision),
      results: await Promise.all(data.queries.map(async (query) => ({ id: query.id, candidates: await glossary.decorate([candidate], identity.edition, state) }))) } }); })();
    return { abort() {} };
  } };
  const settings = { endpoint: 'https://example.test/v1/lookup', info: dictionary.info };
  const first = createRemoteDictionary(settings, api);
  assert.equal((await first.lookup('冷蔵庫'))[0].reviewedChinese.text, '冰箱');
  await glossary.review('revoke', identity, { reviewer: 'test', reason: 'Revoke test' });
  const restored = createRemoteDictionary(settings, api);
  assert.equal((await restored.lookup('冷蔵庫'))[0].reviewedChinese, undefined);
  assert.equal(requests[1].queries.length, 0); assert.equal(requests[2].queries.length, 1);
  fail = true;
  await assert.rejects(restored.lookup('冷蔵庫'), { code: 'network' });
});

test('client feedback sends only identity/category, never photo, model text, credentials or arbitrary extra fields', async () => {
  let captured;
  const remote = createRemoteDictionary({ endpoint: 'https://example.test/v1/lookup', info: { edition: '2026-10-18' } }, {
    request(options) { captured=options; options.success({statusCode:202,data:{id:'receipt',status:'pending'}}); return {abort(){}}; },
  });
  await remote.submitFeedback({ dictionaryStatus:'matched',dictionaryCandidate:'1:0:0',reading:'ほん',dictionaryEdition:'2026-10-18',
    photo:'private',chinese:'中文',apiKey:'private',imageUrl:'private' },'meaning');
  assert.equal(captured.url,'https://example.test/v1/feedback');
  assert.deepEqual(JSON.parse(captured.data),{candidateKey:'1:0:0',reading:'ほん',edition:'2026-10-18',category:'meaning'});
  await assert.rejects(remote.submitFeedback({dictionaryStatus:'ai'},'meaning'),{code:'identity'});
});

test('legacy import has explicit provenance, cannot overwrite reviews or resurrect revoked meanings', async (t) => {
  const { glossary, identity, candidate } = await setup(t);
  const records = [{ ...identity, chinese: '冰箱' }], digest = 'a'.repeat(64);
  assert.equal((await glossary.importLegacy(records, digest)).imported, 1);
  assert.equal((await glossary.decorate([candidate], identity.edition))[0].reviewedChinese.source, 'legacy-curated-import');
  assert.equal((await glossary.importLegacy(records, digest)).imported, 0);
  await glossary.review('approve', identity, { ...review, chinese: '电冰箱' });
  await glossary.importLegacy(records, digest);
  assert.equal((await glossary.decorate([candidate], identity.edition))[0].reviewedChinese.text, '电冰箱');
  await glossary.review('revoke', identity, { reviewer: 'test', reason: 'test revocation' });
  assert.equal((await glossary.importLegacy(records, digest)).imported, 0);
  assert.equal((await glossary.decorate([candidate], identity.edition))[0].reviewedChinese, undefined);
});

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { parseObjects } from '../modules/recognition.js';
import { resolveLearningCards, verifyLearningCards, selectionPrompt } from '../modules/dictionary-learning.js';
import { createModelTextRequest } from '../modules/model-stream.js';
import { createServices } from '../modules/services.js';
import { prepareScene } from '../modules/preparation.js';

// Synthetic names exercise transport/cardinality, not visual or lexical quality.
// No remote service, real photograph, paid model, or generated credentials are used.
const count = 120;
const bytes = value => Buffer.byteLength(value, 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
const objects = () => Array.from({ length: count }, (_, i) => ({ japanese: `道具${i}`,
  reading: 'どうぐ', chinese: `物件${i}`, meaning: 'synthetic object', visible: true,
  lookupNames: [], confidence: .98, x: (i + .5) / count }));
const drafts = () => parseObjects({ objects: objects() }, { draft: true });
const itemsIn = prompt => JSON.parse(prompt.slice(prompt.lastIndexOf('如下：\n') + 4));
const choicesFor = items => items.map(item => ({ objectId: item.objectId, source: 'dictionary',
  candidateKey: item.candidates.at(-1).key, chinese: item.chinese, confidence: .98 }));
const candidate = (japanese, offset = 0, gloss = 'a different synthetic meaning') => ({
  key: `${1000000 + Number(japanese.match(/\d+$/)?.[0] || 0) * 16 + offset}:0:0`,
  entryId: String(1000000 + Number(japanese.match(/\d+$/)?.[0] || 0) * 16 + offset),
  sense: 0, japanese, reading: 'どうぐ', gloss, pos: ['n'], fields: [],
});
const evidence = { method: 'controlled_node_fixture', objects: count,
  limitations: ['非视觉准确率测试；物体名与词典候选均为受控夹具',
    '未调用云模型或HTTP；时间仅为本机Node执行耗时，不代表Ink、Studio、眼镜或网络性能',
    '字节数为实际UTF-8字符串长度；未估算模型token或宿主上下文上限'], cases: [] };
function record(name, value) { evidence.cases.push({ name, ...value }); }
function dictionary(lookup = async japanese => [candidate(japanese)]) {
  return { info: { edition: 'synthetic-test' }, lookup, stats: () => ({}), cancel() {}, clear() {} };
}

after(() => {
  if (!process.env.HUNDRED_CARD_EVIDENCE_DIR) return;
  const directory = resolve(process.env.HUNDRED_CARD_EVIDENCE_DIR);
  mkdirSync(directory, { recursive: true });
  evidence.createdAt = new Date().toISOString();
  evidence.sources = Object.fromEntries(['modules/recognition.js', 'modules/dictionary-learning.js',
    'modules/model-stream.js', 'modules/services.js', 'tests/large-scene-recognition.test.mjs']
    .map(path => [path, createHash('sha256').update(readFileSync(path)).digest('hex')]));
  writeFileSync(resolve(directory, 'recognition-evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
});

test('120 valid objects survive parsing while late duplicate and visibility/confidence gates remain active', () => {
  const source = objects();
  const raw = JSON.stringify({ objects: [...source,
    { ...source[0], confidence: .99 },
    { ...source[1], japanese: '不可視', visible: false },
    { ...source[2], japanese: '不確実', confidence: .69 },
    { ...source[3], japanese: '文字真偽', visible: 'true' },
  ] });
  const started = performance.now();
  const cards = parseObjects(raw, { draft: true });
  assert.equal(cards.length, count);
  assert.deepEqual(cards.map(card => card.japanese), source.map(card => card.japanese));
  assert.equal(cards[0].confidence, .99);
  record('parse120', { retained: cards.length, inputBytes: bytes(raw), nodeElapsedMs: performance.now() - started,
    strictFilterAndDedupe: true });
});

test('120 objects with sixteen candidates keep every legal last-candidate selection and bound lookup concurrency', async () => {
  let active = 0, maxActive = 0, lookups = 0, requests = 0, snapshots = 0, publishedRecords = 0;
  let promptBytes = 0, replyBytes = 0, totalCandidates = 0, maxPromptBytes = 0;
  const input = drafts();
  const started = performance.now();
  const cards = await resolveLearningCards(input, dictionary(async japanese => {
    lookups++; maxActive = Math.max(maxActive, ++active);
    await flush(); active--;
    return Array.from({ length: 16 }, (_, i) => candidate(japanese, i, 'synthetic disambiguation gloss '.repeat(12)));
  }), async prompt => {
    requests++;
    const items = itemsIn(prompt);
    assert(items.length <= 10);
    assert(bytes(prompt) <= 65536);
    totalCandidates += items.reduce((sum, item) => sum + item.candidates.length, 0);
    promptBytes += bytes(prompt);
    maxPromptBytes = Math.max(maxPromptBytes, bytes(prompt));
    const reply = JSON.stringify({ choices: choicesFor(items) });
    replyBytes += bytes(reply);
    return reply;
  }, undefined, undefined, partial => { snapshots++; publishedRecords += partial.length; });
  assert.equal(cards.length, count);
  assert.deepEqual(cards.map(card => card.id), input.map(card => card.id));
  assert(cards.every(card => card.dictionaryStatus === 'matched'));
  assert(cards.every((card, i) => card.dictionaryCandidate === candidate(input[i].japanese, 15).key));
  assert(maxActive <= 10);
  assert.equal(requests, 12);
  record('select120x16', { retained: cards.length, matched: cards.filter(card => card.dictionaryStatus === 'matched').length,
    lookups, maxActiveLookups: maxActive, requests, totalCandidates, promptBytes, maxPromptBytes, replyBytes,
    snapshots, publishedCardRecords: publishedRecords, nodeElapsedMs: performance.now() - started });
});

test('a late duplicate selection invalidates only its own object and foreign object ids do not create cards', async () => {
  const input = drafts();
  const cards = await verifyLearningCards(input, dictionary(), async prompt => {
    const choices = choicesFor(itemsIn(prompt));
    const last = choices.find(choice => choice.objectId === 'detected-119');
    return { choices: [...choices, { ...choices[0], objectId: 'foreign-object' }, ...(last ? [last] : [])] };
  });
  assert.equal(cards.length, count);
  assert.deepEqual(cards.map(card => card.id), input.map(card => card.id));
  assert(cards.slice(0, 119).every(card => card.dictionaryStatus === 'matched'));
  assert.equal(cards[119].dictionaryStatus, 'uncertain');
  assert.equal(cards[119].verificationIssue, 'missing-choice');
  record('lateDuplicateSelection', { retained: cards.length, matched: 119, unresolved: 1, foreignIdsAccepted: 0 });
});

test('a truncated first selection batch preserves all 120 placeholders but verifies none from the incomplete prefix', async () => {
  const input = drafts();
  let replyBytes = 0;
  const cards = await resolveLearningCards(input, dictionary(), async prompt => {
    const reply = JSON.stringify({ choices: choicesFor(itemsIn(prompt)) }).slice(0, -12);
    replyBytes = bytes(reply); return reply;
  });
  assert.equal(cards.length, count);
  assert.deepEqual(cards.map(card => card.id), input.map(card => card.id));
  assert(cards.every(card => card.verificationIssue === 'format'));
  assert(cards.every(card => card.dictionaryStatus === 'uncertain'));
  record('truncatedChoices120', { replyBytes, retained: cards.length, matched: 0, formatPending: count,
    prefixNotTrusted: true });
});

function installStreamingModel(t, text, { holdEnd = false } = {}) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'LanguageModel');
  const end = Promise.withResolvers();
  const state = { requests: 0, cancels: 0, destroys: 0, lookups: 0, publications: [] };
  globalThis.LanguageModel = { availability: async () => 'available', create: async () => ({
    promptStreaming() {
      state.requests++;
      const chunks = text.match(/[\s\S]{1,1024}/g) || [''];
      return { read: async () => chunks.length ? { value: chunks.shift(), done: false }
        : holdEnd ? end.promise : { done: true }, cancel() { state.cancels++; } };
    }, destroy() { state.destroys++; },
  }) };
  t.after(() => { if (original) Object.defineProperty(globalThis, 'LanguageModel', original); else delete globalThis.LanguageModel; });
  t.mock.method(console, 'info', () => {});
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('No network allowed in this test'); });
  const service = createServices({ dictionary: dictionary(async japanese => {
    state.lookups++; return [candidate(japanese, 0, 'synthetic object')];
  }), modelTimeoutMs: 2000, verificationTimeoutMs: 2000 }, {
    arrayBufferToBase64: value => Buffer.from(value).toString('base64'),
  });
  t.after(() => service.dispose());
  return { state, end, start: () => service.identify(new Blob(['synthetic-photo']), undefined,
    cards => state.publications.push(cards)) };
}

test('the real identify path retains 120 compact streamed objects, and waits for stream completion before any lookup', async t => {
  const reply = JSON.stringify({ objects: objects() });
  assert(bytes(reply) < 65536);
  const h = installStreamingModel(t, reply, { holdEnd: true });
  const work = h.start(); await flush();
  assert.equal(h.state.lookups, 0);
  assert.equal(h.state.publications.length, 0);
  h.end.resolve({ done: true });
  const cards = await work;
  assert.equal(cards.length, count);
  assert(cards.every(card => card.dictionaryStatus === 'matched'));
  assert.equal(h.state.requests, 1);
  record('identifyCompact120', { replyBytes: bytes(reply), retained: cards.length, matched: count,
    modelRequests: h.state.requests, lookupsBeforeEnd: 0, publicationsBeforeEnd: 0 });
});

test('120 accepted maximum-field objects exceed the 64KiB model output guard and fail explicitly before dictionary work', async t => {
  const expanded = objects().map((item, index) => ({ ...item,
    japanese: '道'.repeat(21) + String(index).padStart(3, '0'), reading: 'あ'.repeat(40),
    chinese: '物'.repeat(17) + String(index).padStart(3, '0'), meaning: 'a'.repeat(80),
    lookupNames: ['品'.repeat(24), '具'.repeat(24)],
  }));
  const reply = JSON.stringify({ objects: expanded });
  assert.equal(parseObjects(reply, { draft: true }).length, count, 'the individual fields and object count are accepted');
  assert(bytes(reply) > 65536);
  const h = installStreamingModel(t, reply);
  await assert.rejects(h.start(), { code: 'MODEL_OUTPUT_LIMIT' });
  assert.equal(h.state.lookups, 0);
  assert.equal(h.state.publications.length, 0);
  assert.equal(h.state.cancels, 1);
  assert(h.state.destroys >= 1);
  record('oversizedAccepted120', { replyBytes: bytes(reply), configuredOutputLimitBytes: 65536,
    directlyParsed: count, identifyPublished: 0, dictionaryLookups: 0, errorCode: 'MODEL_OUTPUT_LIMIT',
    streamCancelled: true, limitation: '构造的字段长度上边界，不代表通常120项输出都超过上限' });
});

test('a model-truncated 120-item vision JSON fails explicitly rather than silently using its complete prefix', async t => {
  const reply = JSON.stringify({ objects: objects() }).slice(0, -12);
  const h = installStreamingModel(t, reply);
  await assert.rejects(h.start(), /识别结果格式异常/);
  assert.equal(h.state.lookups, 0);
  assert.equal(h.state.publications.length, 0);
  record('truncatedVision120', { replyBytes: bytes(reply), identifyPublished: 0, dictionaryLookups: 0,
    error: '识别结果格式异常', prefixNotTrusted: true });
});

test('oversized choices through the actual model text helper keep all 120 unresolved cards and do not auto-retry', async () => {
  let requests = 0, replyBytes = 0, cancelled = 0;
  const cards = await resolveLearningCards(drafts(), dictionary(), async prompt => {
    requests++;
    const reply = JSON.stringify({ choices: choicesFor(itemsIn(prompt)).map(choice => ({ ...choice,
      explanation: '不应输出的解释'.repeat(500) })) });
    replyBytes = bytes(reply);
    return createModelTextRequest({ promptStreaming: () => ({
      read: async () => ({ value: reply, done: true }), cancel() { cancelled++; },
    }), destroy() {} }, prompt, { timeoutMs: 2000 }).finished;
  });
  assert(replyBytes > 65536);
  assert.equal(cards.length, count);
  assert(cards.every(card => card.dictionaryStatus === 'uncertain' && card.verificationIssue === 'request'));
  assert.equal(requests, 1);
  assert.equal(cancelled, 1);
  record('oversizedChoices120', { replyBytes, retained: cards.length, matched: 0, requestPending: count,
    requests, streamCancelled: true, limitation: '故意违反紧凑输出要求的响应，仅用于保护门禁及失败保全' });
});

for (const failure of ['format', 'request']) {
  test(`a third-batch ${failure} failure keeps twenty completed cards, stops further requests and retains all 120`, async () => {
    let requests = 0;
    const snapshots = [];
    const cards = await resolveLearningCards(drafts(), dictionary(), async prompt => {
      requests++;
      if (requests === 3) {
        if (failure === 'format') return '{"choices":[';
        throw new Error('controlled connection failure');
      }
      return { choices: choicesFor(itemsIn(prompt)) };
    }, undefined, undefined, partial => snapshots.push(partial));
    assert.equal(requests, 3);
    assert.equal(cards.length, count);
    assert(cards.slice(0, 20).every(card => card.dictionaryStatus === 'matched'));
    assert(cards.slice(20).every(card => card.verificationIssue === failure));
    assert(snapshots.some(partial => partial.filter(card => card.dictionaryStatus === 'matched').length === 10));
    assert(snapshots.some(partial => partial.filter(card => card.dictionaryStatus === 'matched').length === 20));
    assert(snapshots.every(partial => partial.length === count));
    record(`thirdBatchFailure-${failure}`, { retained: cards.length, matched: 20, pending: 100, requests,
      publishesCompletedBatches: true, noAutomaticTailRequests: true });
  });
}

test('UTF-8 prompt bytes split a sub-ten-object scene without losing candidates or making a second request active', async () => {
  const input = drafts().slice(0, 9);
  let maxBytes = 0, requests = 0, active = 0, maxActive = 0;
  const cards = await verifyLearningCards(input, dictionary(async japanese => Array.from({ length: 16 }, (_, i) =>
    candidate(japanese, i, '仮'.repeat(240)))), async prompt => {
    requests++; maxBytes = Math.max(maxBytes, bytes(prompt));
    maxActive = Math.max(maxActive, ++active);
    assert(bytes(prompt) <= 65536);
    const items = itemsIn(prompt);
    assert(items.every(item => item.candidates.length === 16));
    await flush(); active--;
    return { choices: choicesFor(items) };
  });
  assert.equal(cards.length, 9);
  assert(cards.every(card => card.dictionaryStatus === 'matched'));
  assert(requests > 1);
  assert.equal(maxActive, 1);
  record('byteBoundedNine', { retained: cards.length, matched: cards.length, requests, maxPromptBytes: maxBytes, maxActiveSelections: maxActive });
});

test('one oversized object is retained as unresolved without blocking normal objects even in a small scene', async () => {
  const input = drafts().slice(0, 3);
  let requests = 0;
  const cards = await verifyLearningCards(input, dictionary(async japanese => [{ ...candidate(japanese),
    fields: japanese === input[1].japanese ? ['x'.repeat(65536)] : [] }]), async prompt => {
    requests++;
    const items = itemsIn(prompt);
    assert(bytes(prompt) <= 65536);
    assert.deepEqual(items.map(item => item.objectId), [input[0].id, input[2].id]);
    return { choices: choicesFor(items) };
  });
  assert.equal(cards.length, 3);
  assert.equal(requests, 1);
  assert.deepEqual(cards.map(card => card.dictionaryStatus), ['matched', 'uncertain', 'matched']);
  assert.equal(cards[1].verificationIssue, 'input-limit');
  record('singleOversizedCandidate', { retained: 3, matched: 2, pending: 1, requests, oversizedPromptSent: false });
});

test('a normal ten-item scene still uses the original one-request prompt and legal cross-batch answers cannot escape their scope', async () => {
  const input = drafts().slice(0, 10);
  let requests = 0;
  const cards = await verifyLearningCards(input, dictionary(), async prompt => {
    requests++;
    assert.equal(prompt, selectionPrompt(input.map(card => ({ card, candidates: [candidate(card.japanese)] }))));
    return { choices: [...choicesFor(itemsIn(prompt)), { objectId: 'detected-10', source: 'dictionary',
      candidateKey: candidate('道具10').key, chinese: '物件10', confidence: .98 }] };
  });
  assert.equal(requests, 1);
  assert.equal(cards.length, 10);
  assert(cards.every(card => card.dictionaryStatus === 'matched'));
});

test('a later batch failure stops automatic repair of earlier renamed objects as well as the selection tail', async () => {
  let requests = 0;
  const passes = [];
  const cards = await resolveLearningCards(drafts(), dictionary(), async (prompt, pass) => {
    requests++; passes.push(pass);
    if (requests === 2) throw new Error('controlled later failure');
    return { choices: itemsIn(prompt).map(item => ({ objectId: item.objectId, source: 'lookup', candidateKey: null, meaning: item.meaning,
      visible: true, confidence: .98, japanese: `修正${item.objectId.slice(9)}`, reading: 'しゅうせい', chinese: item.chinese })) };
  });
  assert.equal(cards.length, count);
  assert.equal(requests, 2);
  assert.deepEqual(passes, [0, 0]);
  assert(cards.slice(0, 10).every(card => card.verificationIssue === 'rename'));
  assert(cards.slice(10).every(card => card.verificationIssue === 'request'));
});

test('the fixed preparation deadline stops later selection batches and rejects late replies without losing completed cards', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const held = Promise.withResolvers();
  let requests = 0, cancelled = false, latePrompt, publications = 0;
  const operation = prepareScene({
    identify: (onPhase, onCards) => resolveLearningCards(drafts(), dictionary(), async prompt => {
      requests++;
      if (requests === 2) { latePrompt = prompt; return held.promise; }
      return { choices: choicesFor(itemsIn(prompt)) };
    }, () => { if (cancelled) throw new Error('cancelled'); }, onPhase, onCards),
    cancelIdentify: () => { cancelled = true; },
    prepareAudio: async () => {}, onCards: () => { publications++; },
    timeoutMs: 75000, preparationTimeoutMs: 30000, recognitionTimeoutMs: 45000,
  });
  await flush();
  assert.equal(requests, 2);
  t.mock.timers.tick(30000);
  const result = await operation;
  assert.equal(result.length, count);
  assert.equal(result.filter(card => card.dictionaryStatus === 'matched').length, 10);
  assert.equal(cancelled, true);
  const beforeLate = publications;
  held.resolve({ choices: choicesFor(itemsIn(latePrompt)) }); await flush();
  assert.equal(requests, 2);
  assert.equal(publications, beforeLate);
  record('fixedPreparationDeadline', { retained: result.length, matched: 10, requests,
    preparationTimeoutMs: 30000, latePublications: 0, additionalRequestsAfterDeadline: 0 });
});

function installIndependentSessions(t, { failSelection = 0, holdSelection = 0, sceneSize = count } = {}) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'LanguageModel');
  const held = Promise.withResolvers(), newerVision = Promise.withResolvers();
  const state = { sessions: [], selections: 0, visions: 0, cloned: 0, publications: [],
    holdNewVision: false, failSelection, holdSelection, imageUrls: [], selectionPromptBytes: [], timings: [] };
  globalThis.LanguageModel = { availability: async () => 'available', create: async options => {
    if (state.sessions.length === 1) assert.equal(state.sessions[0].closed, true,
      'the original history must be released before creating the second session');
    const session = { index: state.sessions.length, closed: false, prompts: [], initialPrompts: options.initialPrompts,
      clone() { state.cloned++; assert.fail('batch sessions must not clone accumulated history'); },
      async prompt(input) {
        assert.equal(this.closed, false);
        this.prompts.push(input);
        const content = typeof input === 'string' ? null : input[0].content;
        const text = content ? content.find(part => part.type === 'text').text : input;
        const image = content?.find(part => part.type === 'image_url')?.image_url.url;
        if (image) state.imageUrls.push(image);
        if (text === '识别本图，按objects结构返回。') {
          state.visions++;
          if (state.holdNewVision) return newerVision.promise;
          return JSON.stringify({ objects: objects().slice(0, sceneSize) });
        }
        state.selections++;
        state.selectionPromptBytes.push(bytes(text));
        const items = itemsIn(text);
        if (state.selections === state.failSelection) throw new Error('controlled third-batch failure');
        if (state.selections === state.holdSelection) { state.heldItems = items; return held.promise; }
        return JSON.stringify({ choices: choicesFor(items) });
      }, destroy() { this.closed = true; },
    };
    state.sessions.push(session); return session;
  } };
  t.after(() => { if (original) Object.defineProperty(globalThis, 'LanguageModel', original); else delete globalThis.LanguageModel; });
  t.mock.method(console, 'info', (prefix, value) => {
    if (prefix === '[AIUI recognition]') state.timings.push(JSON.parse(value));
  });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('No network allowed in this test'); });
  const service = createServices({ dictionary: dictionary(async japanese => Array.from({ length: 16 }, (_, i) =>
    candidate(japanese, i, 'synthetic disambiguation gloss '.repeat(12)))),
    modelTimeoutMs: 2000, verificationTimeoutMs: 2000 }, {
    arrayBufferToBase64: value => Buffer.from(value).toString('base64'),
  });
  t.after(() => service.dispose());
  return { service, state, held, newerVision,
    start: () => service.identify(new Blob(['same-original-photo'], { type: 'image/jpeg' }), undefined,
      cards => state.publications.push(cards)) };
}

test('real identify gives twelve independent text selection sessions, without repeated vision or history cloning', async t => {
  const h = installIndependentSessions(t);
  const cards = await h.start();
  assert.equal(cards.length, count);
  assert(cards.every(card => card.dictionaryStatus === 'matched'));
  assert.equal(h.state.visions, 1);
  assert.equal(h.state.selections, 12);
  assert.equal(h.state.sessions.length, 13);
  assert.deepEqual(h.state.sessions.map(session => session.prompts.length), Array(13).fill(1));
  for (const session of h.state.sessions.slice(1)) {
    assert.equal(typeof session.prompts[0], 'string');
    assert.equal(itemsIn(session.prompts[0]).length, 10);
    assert(!JSON.stringify(session.initialPrompts).includes('image_url'));
  }
  assert.equal(h.state.imageUrls.length, 1);
  assert(h.state.sessions.every(session => session.closed));
  assert.equal(h.state.cloned, 0);
  assert.equal(h.state.timings.filter(item => item.stage === 'model-stream' && item.event === 'completed' && item.kind === 'selection').length, 12);
  assert.equal(h.state.timings.filter(item => item.kind === 'repair').length, 0);
  record('identifyIndependentSessions120', { retained: count, matched: count, visionRequests: h.state.visions,
    selectionRequests: h.state.selections, sessions: h.state.sessions.length,
    promptsPerSession: h.state.sessions.map(session => session.prompts.length),
    maxSelectionTextBytes: Math.max(...h.state.selectionPromptBytes), imageRequests: 1, textOnlySelection: true,
    cloneCalls: 0, allSessionsReleased: true, originalReleasedBeforeSecondSession: true });
});

test('real identify preserves twenty published confirmations when the third independent selection request fails', async t => {
  const h = installIndependentSessions(t, { failSelection: 3 });
  const cards = await h.start();
  assert.equal(cards.length, count);
  assert.equal(h.state.selections, 3);
  assert.equal(h.state.sessions.length, 4);
  assert(cards.slice(0, 20).every(card => card.dictionaryStatus === 'matched'));
  assert(cards.slice(20).every(card => card.verificationIssue === 'request'));
  assert(h.state.publications.some(partial => partial.filter(card => card.dictionaryStatus === 'matched').length === 20));
  assert(h.state.sessions.every(session => session.closed));
  record('identifyIndependentSessionFailure', { retained: count, matched: 20, pending: 100,
    selectionRequests: 3, sessions: 4, allSessionsReleased: true });
});

test('cancelling an independent batch retains earlier published cards and its late reply cannot overwrite or close the next recognition', async t => {
  const h = installIndependentSessions(t, { holdSelection: 3 });
  const work = h.start(); await flush();
  assert.equal(h.state.selections, 3);
  const before = h.state.publications.at(-1);
  assert.equal(before.length, count);
  assert.equal(before.filter(card => card.dictionaryStatus === 'matched').length, 20);
  const rejected = assert.rejects(work, { name: 'Cancelled' });
  h.service.cancelRecognition(); await rejected;
  assert(h.state.sessions.every(session => session.closed));
  h.state.holdNewVision = true;
  const newer = h.start(); await flush();
  const active = h.state.sessions.at(-1);
  const publicationsBeforeLate = h.state.publications.length;
  h.held.resolve(JSON.stringify({ choices: choicesFor(h.state.heldItems) })); await flush();
  assert.equal(active.closed, false);
  assert.equal(h.state.publications.length, publicationsBeforeLate);
  assert.equal(h.state.selections, 3);
  h.newerVision.resolve(JSON.stringify({ objects: objects() }));
  const cards = await newer;
  assert.equal(cards.length, count);
  assert(cards.every(card => card.dictionaryStatus === 'matched'));
  record('identifyIndependentSessionCancellation', { oldPublishedCards: count, oldPublishedMatched: 20,
    latePublications: 0, lateReplyClosedNewSession: false, newSceneRetained: count });
});

test('real identify uses separate vision and text sessions even for a normal ten-object scene', async t => {
  const h = installIndependentSessions(t, { sceneSize: 10 });
  const cards = await h.start();
  assert.equal(cards.length, 10);
  assert.equal(h.state.sessions.length, 2);
  assert.equal(h.state.visions, 1);
  assert.equal(h.state.selections, 1);
  assert(h.state.sessions.every(session => session.prompts.length === 1));
});

test('recheck uses independent text sessions after photo release without a second vision analysis', async t => {
  const h = installIndependentSessions(t, { failSelection: 1 });
  const pending = await h.start();
  assert.equal(pending.length, count);
  assert(pending.every(card => card.dictionaryStatus === 'uncertain'));
  h.service.clearPhoto();
  const cards = await h.service.recheck(pending);
  assert.equal(cards.length, count);
  assert(cards.every(card => card.dictionaryStatus === 'matched'));
  assert.equal(h.state.visions, 1);
  assert.equal(h.state.sessions.length, 14);
  assert(h.state.sessions.slice(1).every(session => session.prompts.length === 1 && session.closed));
  assert.equal(h.state.imageUrls.length, 1);
  assert.equal(h.state.timings.filter(item => item.stage === 'model-stream' && item.event === 'completed' && item.kind === 'repair').length, 12);
  record('recheckIndependentSessions120', { retained: count, matched: count, additionalVisionRequests: 0,
    recheckSessions: 12, promptsPerRecheckSession: 1, imageRequests: 1, textOnlySelection: true, allSessionsReleased: true });
});

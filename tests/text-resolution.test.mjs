import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServices } from '../modules/services.js';
import { createBundledDictionary } from '../modules/dictionary-assets.js';
import { parseObjects } from '../modules/recognition.js';
import { reviewedCandidate, selectionPrompt, resolveLearningCards } from '../modules/dictionary-learning.js';
import { canSpeakCard } from '../modules/words.js';

const itemsIn = prompt => JSON.parse(prompt.slice(prompt.lastIndexOf('如下：\n') + 4));
const obj = patch => ({ japanese: '器', reading: 'うつわ', chinese: '容器', meaning: 'vessel',
  objectDescription: '桌面上开口的盒状容器', visible: true, confidence: .85, lookupNames: [], x: .5, ...patch });
const choose = (item, candidate) => ({ objectId: item.objectId, source: 'dictionary', candidateKey: candidate.key,
  chinese: item.chinese, confidence: .96 });
const row = candidate => ({ ...candidate, glossEn: candidate.gloss, glossZh: '候选物品', posZh: '名词', audio: '' });

function harness(t, { objects, results, select, dictionary = createBundledDictionary() }) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'LanguageModel');
  const sessions = [], frames = [], requests = [];
  globalThis.LanguageModel = { availability: async () => 'available', create: async options => {
    assert(options.initialPrompts.every(message => message.role === 'system' && typeof message.content === 'string'));
    if (sessions.length) assert(sessions.at(-1).closed, 'completed visual/text history must be destroyed before the next session');
    const active = { options, inputs: [], closed: false, destroy() { this.closed = true; },
      clone() { assert.fail('never clone photo or prior selection history'); },
      async prompt(input) {
        assert(!this.closed); assert.equal(this.inputs.length, 0, 'each session makes exactly one request');
        this.inputs.push(input); requests.push(input);
        if (typeof input !== 'string') {
          assert.equal(sessions.length, 1, 'only the initial session may receive an image');
          const content = input[0].content;
          assert.equal(content.filter(part => part.type === 'image_url').length, 1);
          return JSON.stringify({ objects });
        }
        assert.match(options.initialPrompts[0].content, /没有照片/);
        assert(!JSON.stringify(options).includes('image_url'));
        assert(!input.includes('data:image'));
        return JSON.stringify(await select(itemsIn(input)));
      } };
    sessions.push(active); return active;
  } };
  t.after(() => original ? Object.defineProperty(globalThis, 'LanguageModel', original) : delete globalThis.LanguageModel);
  t.mock.method(console, 'info', () => {}); t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(String(url), 'https://example.test/v1/resolve', 'no live model, audio or production calls');
    return Response.json({ edition: dictionary.info.edition, results });
  });
  const services = createServices({ dictionary, ...(results ? { lexiconEndpoint: 'https://example.test/v1/resolve' } : {}),
    modelTimeoutMs: 1000, verificationTimeoutMs: 1000, resolveTimeoutMs: 1000 },
    { arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64') });
  t.after(() => services.dispose());
  return { services, sessions, requests, frames,
    start: () => services.identify(new Blob(['offline controlled image']), undefined, cards => frames.push(cards)) };
}

test('optional visible-object descriptions survive parsing and enter text prompts with original meaning and aliases', () => {
  const [card] = parseObjects({ objects: [obj({ lookupNames: ['容器'], objectDescription: '  桌面上开口的盒状容器  ' })] }, { draft: true });
  assert.equal(card.objectDescription, '桌面上开口的盒状容器');
  const [item] = itemsIn(selectionPrompt([{ card, candidates: [] }]));
  assert.equal(item.meaning, 'vessel'); assert.equal(item.objectDescription, card.objectDescription);
  assert.equal(item.reading, 'うつわ'); assert.deepEqual(item.lookupNames, ['容器']);
  assert.equal(item.visible, true); assert.equal(item.confidence, .85);
  for (const bad of [undefined, null, 9, {}]) {
    assert.equal(parseObjects({ objects: [obj({ objectDescription: bad })] }, { draft: true })[0].objectDescription, '');
  }
  assert.equal(parseObjects({ objects: [obj({ objectDescription: '长'.repeat(200) })] }, { draft: true })[0].objectDescription.length, 160);
});

test('four real ambiguous objects get automatic text-only sense selection instead of a manual choice', async t => {
  const dictionary = createBundledDictionary();
  const specs = [
    ['眼鏡', 'めがね', '眼镜', 'eyeglasses', '桌面上带有两个镜片和镜腿的眼镜', '1577670:1:0'],
    ['マウス', 'まうす', '鼠标', 'computer mouse', '键盘旁有按键和滚轮的鼠标', '1127140:0:1'],
    ['エレベーター', 'えれべーたー', '电梯', 'elevator', '楼内带楼层按钮的电梯门', '1030630:0:0'],
    ['ノート', 'のーと', '纸质笔记本', 'notebook', '桌面上翻开、有纸张和横线的笔记本', '1093450:0:0'],
  ];
  const objects = specs.map(([japanese, reading, chinese, meaning, objectDescription], i) =>
    obj({ japanese, reading, chinese, meaning, objectDescription, confidence: .98, x: i / 4 }));
  const groups = await Promise.all(objects.map(card => dictionary.lookup(card.japanese, card.reading, 48)));
  const h = harness(t, { objects, dictionary, results: groups.map((group, i) => ({ id: `detected-${i}`,
    status: 'ambiguous', candidates: group.slice(0, 2).map(row) })), select: items => {
      assert.equal(items.length, 4, 'even familiar words with actual ambiguity reach semantic selection');
      return { choices: items.map(item => {
        const spec = specs.find(spec => spec[0] === item.japanese);
        assert.equal(item.meaning, spec[3]); assert.equal(item.objectDescription, spec[4]);
        const correct = item.candidates.find(candidate => candidate.key === spec[5]);
        assert(correct, item.japanese); return choose(item, correct);
      }) };
    } });
  const cards = await h.start();
  assert.deepEqual(cards.map(card => card.dictionaryCandidate), specs.map(spec => spec[5]));
  assert(cards.every(canSpeakCard)); assert.equal(h.requests.length, 2); assert.equal(h.sessions.length, 2);
  assert(h.frames.every(cards => cards.every(card => !card.needsChoose && !card.chooseCandidates)));
  assert(h.sessions.every(session => session.closed));
});

test('curated regex matches across real senses cannot silently choose the first candidate', async () => {
  const dictionary = createBundledDictionary();
  for (const japanese of ['ペン', 'ノート', '傘', '鍵', '画面']) {
    const candidates = await dictionary.lookup(japanese, '', 48);
    assert(candidates.length > 1);
    assert.equal(reviewedCandidate({ japanese }, candidates), null, japanese);
  }
});

test('complete first-pass unlisted AI objects retain evidence and need no additional model or photo', async t => {
  const objects = [obj({ japanese: 'リユーザブルマグ', reading: 'りゆーざぶるまぐ', chinese: '可重复使用的杯子',
    meaning: 'reusable mug', objectDescription: '带盖和把手的杯子', lookupNames: ['リユースマグ'], confidence: .98 })];
  const lookedUp = [];
  const dictionary = { info: { edition: 'controlled-empty' }, lookup: async name => { lookedUp.push(name); return []; } };
  const h = harness(t, { objects, dictionary, select: () => assert.fail('complete first-pass AI content must not be generated twice') });
  const [card] = await h.start();
  assert.equal(card.dictionaryStatus, 'ai'); assert.equal(card.meaning, objects[0].meaning);
  assert.equal(card.objectDescription, objects[0].objectDescription); assert.deepEqual(card.lookupNames, objects[0].lookupNames);
  assert.equal(card.dictionaryCandidate, ''); assert.equal(h.requests.length, 1);
  assert(lookedUp.includes('リユーザブルマグ') && lookedUp.includes('リユースマグ'));
});

test('text renaming and subsequent sense verification both use isolated sessions without resending the image', async t => {
  let calls = 0;
  const h = harness(t, { objects: [obj({ japanese: '', reading: '', chinese: '剪刀', meaning: 'scissors', objectDescription: '有两只圆环手柄与交叉刀片的剪刀' })],
    select: items => {
      const item = items[0]; calls++;
      assert.equal(item.meaning, 'scissors'); assert.match(item.objectDescription, /剪刀/);
      if (calls === 1) return { choices: [{ objectId: item.objectId, source: 'lookup', candidateKey: null,
        japanese: 'はさみ', reading: 'はさみ', chinese: '剪刀', meaning: 'scissors', lookupNames: ['鋏'], visible: true, confidence: .97 }] };
      return { choices: [choose(item, item.candidates.find(candidate => /scissors/.test(candidate.gloss)))] };
    } });
  const [card] = await h.start();
  assert.equal(card.dictionaryStatus, 'matched'); assert.equal(card.reading, 'はさみ');
  assert.equal(h.sessions.length, 3); assert.equal(h.requests.filter(input => typeof input !== 'string').length, 1);
});

test('text retry rejects missing visual evidence without requesting a model', async t => {
  const h = harness(t, { objects: [], select: () => assert.fail('incomplete evidence must not be sent') });
  await assert.rejects(h.services.recheck([{ ...obj({ meaning: '', objectDescription: '' }), dictionaryStatus: 'uncertain' }]), /物品信息不足/);
  assert.equal(h.sessions.length, 0);
});

test('AI candidate completion checks aliases and does not bypass a known word with an unlisted alternative', async () => {
  const original = { ...obj({ japanese: '未知器具', reading: 'みちきぐ', lookupNames: ['冷蔵庫'], meaning: 'refrigerator', confidence: .85 }), id: 'x' };
  let requests = 0;
  const cards = await resolveLearningCards([original], createBundledDictionary(), async () => {
    requests++;
    return { choices: [{ objectId: 'x', source: 'ai', candidateKey: null, japanese: 'リユーザブルマグ',
      reading: 'りゆーざぶるまぐ', chinese: '可重复使用的杯子', meaning: 'refrigerator', visible: true, confidence: .98 }] };
  });
  assert.equal(requests, 2);
  assert(cards.every(card => !canSpeakCard(card)), 'existing alias candidates cannot be bypassed by AI supplementation');
});


test('a changed or absent explicit meaning cannot rename the original object or create an AI supplement', async () => {
  for (const source of ['lookup', 'ai']) for (const meaning of [undefined, 'reusable mug']) {
    let requests = 0;
    const [card] = await resolveLearningCards([{ ...obj({ japanese: '未知器具', reading: 'みちきぐ',
      meaning: 'refrigerator', confidence: .85 }), id: 'x' }],
    { info: { edition: 'empty' }, lookup: async () => [] }, async () => {
      requests++;
      return { choices: [{ objectId: 'x', source, candidateKey: null, japanese: 'リユーザブルマグ',
        reading: 'りゆーざぶるまぐ', chinese: '可重复使用的杯子', meaning, visible: true, confidence: .98 }] };
    });
    assert.equal(requests, 1);
    assert.equal(card.japanese, '未知器具'); assert.equal(card.meaning, 'refrigerator');
    assert(!canSpeakCard(card)); assert.equal(card.dictionaryStatus, 'skipped');
    assert.equal(card.verificationIssue, source === 'ai' && meaning === undefined ? 'incomplete-evidence' : 'no-candidate');
  }
});

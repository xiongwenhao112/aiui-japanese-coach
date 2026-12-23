import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBundledDictionary } from '../modules/dictionary-assets.js';
import { resolveLearningCards, verifyLearningCards, dedupeLearningCards } from '../modules/dictionary-learning.js';
import { parseObjects, VISION_PROMPT } from '../modules/recognition.js';
import { createServices } from '../modules/services.js';
import { canSpeakCard, WORDS } from '../modules/words.js';
import config from '../config.js';
import { normalizeObjectCard } from '../modules/object-names.js';

const draft = (japanese, chinese, reading = '', index = 0) => ({ id: `object-${index}`, japanese, chinese, reading,
  visible: true, confidence: 0.98, x: index / 10, practiced: false });
const itemsIn = (prompt) => JSON.parse(prompt.slice(prompt.lastIndexOf('如下：\n') + 4));
const choice = (item, candidate, chinese = item.chinese) => ({ objectId: item.objectId, source: 'dictionary',
  candidateKey: candidate.key, chinese, confidence: 0.98, chinesePronunciation: '' });

// Actual dictionary evidence, mocked visual/sense decisions. These cases check
// arbitrary lexical retrieval, not the accuracy of any live vision provider.
const scenes = [
  [['鍋', '锅', 'なべ', /pot|saucepan/i], ['フライパン', '平底锅', 'ふらいぱん', /frying pan/i],
    ['包丁', '菜刀', 'ほうちょう', /kitchen knife/i], ['箸', '筷子', 'はし', /chopstick/i],
    ['スプーン', '勺子', 'すぷーん', /spoon/i], ['冷蔵庫', '冰箱', 'れいぞうこ', /refrigerator/i],
    ['電子レンジ', '微波炉', 'でんしれんじ', /microwave/i]],
  [['タオル', '毛巾', 'たおる', /towel/i], ['石鹸', '肥皂', 'せっけん', /soap/i],
    ['鏡', '镜子', 'かがみ', /mirror/i], ['洗面台', '洗脸台', 'せんめんだい', /wash|vanity/i],
    ['洗濯機', '洗衣机', 'せんたくき', /washing machine/i]],
  [['信号機', '信号灯', 'しんごうき', /traffic|signal/i], ['横断歩道', '人行横道', 'おうだんほどう', /crosswalk|crossing/i],
    ['自転車', '自行车', 'じてんしゃ', /bicycle/i], ['自動車', '汽车', 'じどうしゃ', /automobile|motorcar/i],
    ['バス', '公交车', 'ばす', /bus/i], ['消火栓', '消防栓', 'しょうかせん', /hydrant/i]],
  [['木', '树', 'き', /^tree/i], ['葉', '叶子', 'は', /leaf|leaves/i], ['石', '石头', 'いし', /stone/i],
    ['犬', '狗', 'いぬ', /^dog/i], ['猫', '猫', 'ねこ', /^cat/i], ['鳥', '鸟', 'とり', /^bird/i]],
  [['ヘッドホン', '耳机', 'へっどほん', /headphone/i], ['マウス', '鼠标', 'まうす', /mouse.*comput|computer.*mouse/i],
    ['充電器', '充电器', 'じゅうでんき', /charger/i], ['コンセント', '插座', 'こんせんと', /outlet|socket/i],
    ['はさみ', '剪刀', 'はさみ', /scissors/i], ['定規', '尺子', 'じょうぎ', /ruler/i],
    ['段ボール', '瓦楞纸板', 'だんぼーる', /corrugated/i], ['スーツケース', '行李箱', 'すーつけーす', /suitcase/i]],
  [['ドライバー', '螺丝刀', 'どらいばー', /screwdriver/i], ['金槌', '锤子', 'かなづち', /hammer/i],
    ['ペンチ', '钳子', 'ぺんち', /pliers/i], ['ねじ', '螺丝', 'ねじ', /screw/i]],
];

test('36 non-curated objects in six scenes select legal readings and meanings from the complete dictionary', async () => {
  const dictionary = createBundledDictionary();
  let total = 0;
  for (const scene of scenes) {
    const drafts = scene.map(([ja, zh, reading], index) => draft(ja, zh, reading, index));
    assert(drafts.every((card) => !WORDS.some((word) => word.japanese === card.japanese)));
    let requests = 0;
    const cards = await resolveLearningCards(drafts, dictionary, async (prompt) => {
      requests++;
      return { choices: itemsIn(prompt).map((item) => {
        const spec = scene.find(([ja]) => ja === item.japanese);
        const candidate = item.candidates.find((c) => c.reading === spec[2] && spec[3].test(c.gloss));
        assert(candidate, `Missing ${item.japanese}: ${JSON.stringify(item.candidates)}`);
        return choice(item, candidate);
      }) };
    });
    assert.equal(requests, 1);
    assert.equal(cards.length, scene.length);
    for (const [index, card] of cards.entries()) {
      assert.equal(card.id, drafts[index].id);
      assert.equal(card.dictionaryStatus, 'matched');
      assert.equal(card.reading, scene[index][2]);
      assert.notEqual(card.romaji, '暂缺');
      assert(canSpeakCard(card));
    }
    total += cards.length;
  }
  assert.equal(total, 36);
});

test('parsing preserves all valid objects beyond thirty and still bounds aliases and rejects uncertain objects', () => {
  const objects = Array.from({ length: 41 }, (_, i) => ({ ...draft(`物品${i}`, `物体${i}`, '', i), x: i / 41 }));
  const cards = parseObjects({ objects: [
    ...objects.map(card => ({ ...card, visible: 'true' })),
    ...objects,
    { ...objects[0], confidence: 0.99, reading: 'もの' },
    { ...draft('不可視', '不可见'), visible: false },
    { ...draft('低信頼', '不确定'), confidence: 0.69 },
  ] }, { draft: true });
  assert.equal(cards.length, 41);
  assert.deepEqual(cards.map(card => card.chinese), objects.map(card => card.chinese));
  assert.equal(cards[0].reading, 'もの', 'the strongest duplicate still wins');
  const [card] = parseObjects({ objects: [{ ...draft('', '冰箱'), lookupNames: ['冷蔵庫', '冷蔵庫', '<script>', '冷凍庫', '家電'] }] }, { draft: true });
  assert.equal(card.chinese, '冰箱');
  assert.deepEqual(card.lookupNames, ['冷蔵庫', '冷凍庫']);
  assert.doesNotMatch(VISION_PROMPT, /最多\d+种|少于上限/);
  assert.match(VISION_PROMPT, /同类只列一次，不凑数、不拆零件/);
  assert.deepEqual(parseObjects({ objects: [] }, { draft: true }), []);
  assert.equal(normalizeObjectCard(draft('constructor', '物品')).japanese, 'constructor');
});

test('one scene with 36 real dictionary objects retains every legal selection beyond twenty and thirty', async () => {
  const scene = scenes.flat();
  const drafts = scene.map(([ja, zh, reading], index) => ({ ...draft(ja, zh, reading, index), x: index / scene.length }));
  let requests = 0;
  const cards = await resolveLearningCards(drafts, createBundledDictionary(), async prompt => {
    requests++;
    const items = itemsIn(prompt);
    assert(items.length <= 10);
    return { choices: items.map(item => {
      const spec = scene.find(([ja]) => ja === item.japanese);
      const candidate = item.candidates.find(c => c.reading === spec[2] && spec[3].test(c.gloss));
      assert(candidate, item.japanese);
      return choice(item, candidate);
    }) };
  });
  assert.equal(requests, 4);
  assert.equal(cards.length, 36);
  assert.deepEqual(cards.map(card => card.id), drafts.map(card => card.id));
  assert(cards.every(card => card.dictionaryStatus === 'matched' && canSpeakCard(card)));
});

test('long selection responses are scoped to requested ids and reject even late duplicate answers', async () => {
  const scene = scenes.flat();
  const drafts = scene.map(([ja, zh, reading], index) => ({ ...draft(ja, zh, reading, index), x: index / scene.length }));
  const cards = await verifyLearningCards(drafts, createBundledDictionary(), async prompt => {
    const choices = itemsIn(prompt).map(item => {
      const spec = scene.find(([ja]) => ja === item.japanese);
      const candidate = item.candidates.find(c => c.reading === spec[2] && spec[3].test(c.gloss));
      assert(candidate, item.japanese);
      return choice(item, candidate);
    });
    const repeated = choices.find(item => item.objectId === 'object-31');
    return { choices: [
      ...Array.from({ length: 40 }, (_, i) => ({ ...choices[0], objectId: `unrequested-${i}` })),
      ...choices,
      ...(repeated ? [{ ...repeated }, { ...repeated }] : []),
    ] };
  });
  assert.equal(cards.length, 36);
  assert.equal(cards.filter(card => card.dictionaryStatus === 'matched').length, 35);
  assert.equal(cards[31].verificationIssue, 'missing-choice');
  assert(!canSpeakCard(cards[31]));
  assert.equal(cards[35].dictionaryStatus, 'matched', 'later legal answers are not hidden by extra or duplicate responses');
});

test('arbitrary synonyms retrieve dictionary candidates without automatically choosing a different object', async () => {
  const dictionary = createBundledDictionary();
  const card = { ...draft('台所の冷やす機械', '冰箱'), lookupNames: ['冷蔵庫'] };
  const [pending] = await verifyLearningCards([card], dictionary, async (prompt) => {
    assert(itemsIn(prompt)[0].candidates.some((item) => /refrigerator/.test(item.gloss)));
    return { choices: [] };
  });
  assert(!canSpeakCard(pending));
  const [matched] = await resolveLearningCards([card], dictionary, async (prompt) => {
    const item = itemsIn(prompt)[0];
    return { choices: [choice(item, item.candidates.find((c) => /refrigerator/.test(c.gloss)))] };
  });
  assert.equal(matched.japanese, '冷蔵庫');
  assert.equal(matched.reading, 'れいぞうこ');
});

test('a Chinese-only name is renamed, re-looked-up and verified automatically without a whitelist', async () => {
  let requests = 0;
  const phases = [];
  const [card] = await resolveLearningCards([draft('', '剪刀')], createBundledDictionary(), async (prompt, pass) => {
    requests++;
    const item = itemsIn(prompt)[0];
    if (pass === 0) return { choices: [{ objectId: item.objectId, source: 'lookup', candidateKey: null,
      visible: true, confidence: 0.98, japanese: 'はさみ', reading: 'はさみ', chinese: '剪刀', meaning: 'scissors', lookupNames: ['鋏'] }] };
    assert.equal(item.previousIssue, 'rename');
    const candidate = item.candidates.find((c) => /scissors/.test(c.gloss));
    assert(candidate);
    return { choices: [choice(item, candidate)] };
  }, undefined, (phase) => phases.push(phase));
  assert.equal(requests, 2);
  assert.deepEqual(phases, ['verifying', 'repairing']);
  assert.equal(card.dictionaryStatus, 'matched');
  assert.equal(card.reading, 'はさみ');
});

test('partial and duplicate choices retain confirmed cards without a redundant automatic request', async () => {
  const dictionary = createBundledDictionary();
  const cards = [draft('冷蔵庫', '冰箱', '', 0), draft('鏡', '镜子', '', 1), draft('本', '书', '', 2)];
  let requests = 0;
  const result = await resolveLearningCards(cards, dictionary, async (prompt, pass) => {
    requests++;
    const items = itemsIn(prompt);
    assert(items.every((item) => item.japanese !== '本'));
    if (pass === 0) {
      const item = items.find((item) => item.japanese === '冷蔵庫');
      const mirror = items.find((item) => item.japanese === '鏡');
      return { choices: [choice(item, item.candidates[0]), choice(mirror, mirror.candidates[0]), choice(mirror, mirror.candidates[0])] };
    }
    assert.equal(items.length, 1);
    assert.equal(items[0].japanese, '鏡');
    return { choices: [choice(items[0], items[0].candidates.find((c) => /mirror/.test(c.gloss)))] };
  });
  assert.equal(requests, 1);
  assert.deepEqual(result.map((card) => card.id), cards.map((card) => card.id));
  assert.equal(result[0].dictionaryStatus, 'matched');
  assert.equal(result[1].dictionaryStatus, 'uncertain');
  assert.equal(result[2].dictionaryStatus, 'matched');
});

test('an AI-corrected dictionary word is offered for real sense selection before being labelled matched', async () => {
  let requests = 0;
  const [card] = await resolveLearningCards([draft('マグの中身', '咖啡')], createBundledDictionary(), async (prompt, pass) => {
    requests++;
    const item = itemsIn(prompt)[0];
    if (pass === 0) return { choices: [{ objectId: item.objectId, source: 'ai', candidateKey: null, visible: true,
      japanese: 'コーヒー', reading: 'こーひー', chinese: '咖啡', meaning: 'coffee', confidence: 0.98 }] };
    return { choices: [choice(item, item.candidates.find((c) => /coffee/i.test(c.gloss)))] };
  });
  assert.equal(requests, 2);
  assert.equal(card.dictionaryStatus, 'matched');
  assert.equal(card.reading, 'こーひー');
  assert(card.dictionaryEntryId);
});

test('malformed verification stops after one attempt and cannot become a fabricated matched card', async () => {
  let requests = 0;
  const [card] = await resolveLearningCards([draft('不明な物', '不明物体')], createBundledDictionary(), async () => {
    requests++; return 'invalid';
  });
  assert.equal(requests, 1);
  assert.equal(card.verificationIssue, 'format');
  assert(!canSpeakCard(card));
  assert.equal(card.reading, '待核对');
});

test('reading search uses legal written forms and aliases deduplicate by the chosen dictionary identity', async () => {
  const dictionary = createBundledDictionary();
  const candidate = (await dictionary.lookup('れいぞうこ')).find((c) => /refrigerator/.test(c.gloss));
  assert.equal(candidate.japanese, '冷蔵庫');
  const shared = { dictionaryStatus: 'matched', dictionaryEntryId: candidate.entryId,
    dictionarySense: candidate.sense, reading: candidate.reading };
  assert.equal(dedupeLearningCards([{ ...draft('冷蔵庫', '冰箱'), ...shared },
    { ...draft('れいぞうこ', '冰箱', '', 1), ...shared }]).length, 1);
});

test('network failure returns promptly; explicit retry uses preserved object evidence in a fresh text session after photo release', async (context) => {
  const previous = globalThis.LanguageModel;
  const dictionary = createBundledDictionary();
  let created = 0;
  let destroyed = 0;
  let calls = 0;
  let visionCalls = 0;
  globalThis.LanguageModel = { availability: async () => 'available', create: async () => {
    const number = ++created;
    let closed = false;
    // Count released sessions, not repeated cleanup calls on the same owner.
    return { destroy() { if (!closed) { closed = true; destroyed++; } }, prompt: async (input) => {
      assert.equal(closed, false, 'a failed request must never reuse its destroyed session');
      calls++;
      if (number === 1 && calls === 1) { visionCalls++; return JSON.stringify({ objects: [{ ...draft('冷蔵庫', '冰箱'), meaning: 'refrigerator', objectDescription: '直立箱体有两扇门' }] }); }
      if (number === 2) throw new Error('network');
      assert.equal(typeof input, 'string');
      const item = itemsIn(input)[0];
      assert.equal(item.meaning, 'refrigerator');
      assert.equal(item.objectDescription, '直立箱体有两扇门');
      assert.equal(item.previousIssue, 'request');
      return JSON.stringify({ choices: [choice(item, item.candidates.find((c) => /refrigerator/.test(c.gloss)))] });
    } };
  } };
  context.after(() => { if (previous) globalThis.LanguageModel = previous; else delete globalThis.LanguageModel; });
  const service = createServices({ ...config, dictionary }, { arrayBufferToBase64: (bytes) => Buffer.from(bytes).toString('base64') });
  context.after(() => service.dispose());
  const cards = await service.identify(new Blob(['photo'], { type: 'image/jpeg' }));
  assert.equal(calls, 2);
  assert(!canSpeakCard(cards[0]));
  service.clearPhoto();
  const updated = await service.recheck(cards);
  assert.equal(calls, 3);
  assert.equal(visionCalls, 1);
  assert.equal(created, 3);
  assert.equal(destroyed, 3);
  assert(updated.every((card) => card.dictionaryStatus === 'matched'));
});

test('cancelling between verification and repair prevents another model request', async () => {
  let cancelled = false;
  let calls = 0;
  await assert.rejects(resolveLearningCards([draft('冷蔵庫', '冰箱')], createBundledDictionary(), async () => {
    calls++; cancelled = true; return 'invalid';
  }, () => { if (cancelled) throw new Error('cancelled'); }), /cancelled/);
  assert.equal(calls, 1);
});

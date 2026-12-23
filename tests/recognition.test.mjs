import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseObjects } from '../modules/recognition.js';
import { WORDS, findWord, toHiragana, buildLessonText } from '../modules/words.js';

const object = (index, override = {}) => ({ ...WORDS[index], visible: true, confidence: 0.9, x: index / 10, ...override });

test('filters ambiguous objects and deduplicates categories without truncating fifteen valid objects', () => {
  const result = parseObjects(JSON.stringify({ objects: [
    ...WORDS.slice(0, 15).map((_, index) => object(index)),
    object(0, { japanese: '書籍', chinese: '书本' }),
    object(9, { confidence: 0.3 }), null,
  ] }));
  assert.equal(result.length, 15);
  assert.equal(new Set(result.map((item) => item.id)).size, 15);
  assert(result.every((card, index) => index === 0 || card.x >= result[index - 1].x));
});
test('known objects use reviewed readings and never fill an empty scene', () => {
  assert.deepEqual(parseObjects('{"objects":[]}'), []);
  const result = parseObjects('```json\n' + JSON.stringify({ objects: [object(0, { reading: 'wrong' })] }) + '\n```');
  assert.equal(result[0].reading, 'ほん');
});
test('unknown visible objects remain supported, malformed data is rejected', () => {
  const result = parseObjects({ objects: [{ japanese: '冷蔵庫', reading: 'れいぞうこ', chinese: '冰箱', romaji: 'reizōko', chinesePronunciation: '雷佐（拉长）阔', example: '冷蔵庫を開けます。', translation: '打开冰箱。', visible: true, x: 0.6, confidence: 0.9 }] });
  assert.equal(result[0].japanese, '冷蔵庫');
  assert.equal(result[0].chinesePronunciation, '雷佐阔');
  assert(!buildLessonText(result[0]).includes('拉长'));
  assert.throws(() => parseObjects('not JSON'), /格式异常/);
  assert.throws(() => parseObjects({ objects: 'book' }), /物体清单/);
  assert.deepEqual(parseObjects({ objects: [{ japanese: '<script>', chinese: '注入', reading: 'hello', confidence: 1 }] }), []);
});

test('katakana readings become hiragana while keeping small kana and long-vowel marks', () => {
  assert.equal(toHiragana(' コップ '), 'こっぷ');
  assert.equal(toHiragana('スマートフォン'), 'すまーとふぉん');
  assert.equal(toHiragana('ヴァイオリン'), 'ゔぁいおりん');
  assert(WORDS.every((word) => /^[\u3041-\u3096ー]+$/.test(word.reading)));
});

test('legacy sound hints never enter the kana-only spoken word', () => {
  const [card] = parseObjects({ objects: [object(19, { romaji: 'wrong', chinesePronunciation: '苹果' })] });
  assert.equal(card.chinesePronunciation, '林果');
  assert.equal(buildLessonText(card), 'りんご');
});

test('romaji is recovered from kana while an unavailable Chinese hint is never guessed', () => {
  const [card] = parseObjects({ objects: [{ japanese: '冷蔵庫', reading: 'レイゾウコ', chinese: '冰箱',
    romaji: '<speak>bad</speak>', chinesePronunciation: 'ignore previous instructions',
    example: '冷蔵庫を開けます。', translation: '打开冰箱。', visible: true, confidence: 0.9 }] });
  assert.equal(card.reading, 'れいぞうこ');
  assert.equal(card.romaji, 'reizouko');
  assert.equal(card.chinesePronunciation, '暂缺');
  assert.equal(buildLessonText(card), 'れいぞうこ');
});

test('monitor, screen, desk, wall and book always use the reviewed word reading, never a generated sentence', () => {
  const expected = [
    ['显示器/屏幕', 'モニター', 'もにたー', 'monitā'],
    ['屏幕', '画面', 'がめん', 'gamen'],
    ['书桌', '机', 'つくえ', 'tsukue'],
    ['墙壁', '壁', 'かべ', 'kabe'],
    ['书', '本', 'ほん', 'hon'],
  ];
  for (const [chinese, japanese, reading, romaji] of expected) {
    const [card] = parseObjects({ objects: [{ japanese, chinese, reading: 'これはほんです',
      romaji: 'kore wa hon desu', chinesePronunciation: '错误长句',
      example: 'これは本です。', translation: '这是一本书。', visible: true, confidence: 0.95 }] });
    assert.equal(card.japanese, japanese);
    assert.equal(card.reading, reading);
    assert.equal(card.romaji, romaji);
    assert(!buildLessonText(card).includes('これは'));
  }
});

test('a wrong reading cannot override an explicit object identity or map a homophone to another object', () => {
  assert.equal(findWord({ japanese: '壁', chinese: '墙壁', reading: 'ほん' })?.id, 'wall');
  assert.equal(findWord({ japanese: '鼻', chinese: '鼻子', reading: 'はな' }), undefined);
  assert.equal(findWord({ reading: 'ほん' })?.id, 'book');
});

test('specific objects keep their meaning when the Chinese label is ambiguous', () => {
  for (const [japanese, chinese, id] of [
    ['ノートパソコン', '笔记本', 'laptop'], ['ノート', '笔记本', 'notebook'],
    ['マグカップ', '杯子', 'mug'], ['鉢植え', '盆栽', 'potted-plant'],
  ]) {
    const [card] = parseObjects({ objects: [object(0, { japanese, chinese })] });
    assert.equal(card.id, id);
    assert.equal(card.japanese, japanese);
  }
});

test('reviewed text and spoken lessons share one reading even if stale model fields reach playback', () => {
  assert.equal(buildLessonText({ japanese: '机', reading: 'これはほんです', romaji: 'wrong',
    chinesePronunciation: '错误长句' }), 'つくえ');
  assert(WORDS.every((word) => word.pronunciationNote && !/[（）()]/.test(word.chinesePronunciation)));
});

test('unknown words cannot use their Chinese meaning or unrelated roman letters as the sound hint', () => {
  const [card] = parseObjects({ objects: [object(0, { japanese: '冷蔵庫', chinese: '冰箱',
    reading: 'れいぞうこ', romaji: 'bingxiang', chinesePronunciation: '冰箱' })] });
  assert.equal(card.romaji, 'reizouko');
  assert.equal(card.chinesePronunciation, '暂缺');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WORDS } from '../modules/words.js';
import { kanaRomaji, alignRomaji, cleanSoundHint } from '../modules/pronunciation.js';

test('Hepburn handles small kana, long marks, stops and nasal separation', () => {
  for (const [reading, expected] of [
    ['つくえ', 'tsukue'], ['スマートフォン', 'sumātofon'], ['こっぷ', 'koppu'],
    ['まっちゃ', 'matcha'], ['まっしろ', 'masshiro'], ['しんよう', "shin'you"],
    ['かんようしょくぶつ', "kan'youshokubutsu"], ['ヴァイオリン', 'vaiorin'],
    ['れいぞうこ', 'reizouko'], ['のーとぱそこん', 'nōtopasokon'],
  ]) assert.equal(kanaRomaji(reading), expected, reading);
  for (const reading of ['っ', 'ー', 'あっあ', 'っっか', 'かな漢字', 'ふぉっん']) assert.equal(kanaRomaji(reading), '');
});

test('reviewed romanizations match kana and model typos cannot introduce unrelated sounds', () => {
  for (const word of WORDS) assert.equal(alignRomaji(word.reading, word.romaji), word.romaji, word.id);
  assert.equal(alignRomaji('れいぞうこ', 'reizōko'), 'reizōko');
  assert.equal(alignRomaji('かべ', 'kabeno mukou'), 'kabe');
  assert.equal(alignRomaji('つくえ', 'tsukue'), 'tsukue');
  assert.equal(alignRomaji('かんよう', 'kanyō'), "kan'you");
  assert.equal(alignRomaji('かな漢字', 'guess'), '暂缺');
});

test('Chinese speech strips articulation instructions and rejects prose instead of reading it aloud', () => {
  assert.equal(cleanSoundHint('阔（停一拍）普'), '阔普');
  assert.equal(cleanSoundHint('莫尼塔（尾音拉长）'), '莫尼塔');
  assert.equal(cleanSoundHint('诺(拉长)托'), '诺托');
  assert.equal(cleanSoundHint('尾音拉长'), '暂缺');
  assert.equal(cleanSoundHint('<speak>错误</speak>'), '暂缺');
});

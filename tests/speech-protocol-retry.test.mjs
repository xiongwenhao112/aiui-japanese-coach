import { test } from 'node:test';
import assert from 'node:assert/strict';
import { synthesisRequest } from '../modules/speech-protocol.js';
import { toHiragana } from '../modules/pronunciation.js';

const settings = { model: 'qwen3-tts-flash', voice: 'Cherry' };
function pair(japanese, reading, dictionaryStatus = 'matched') {
  const card = Object.freeze({ japanese, reading, dictionaryStatus });
  const segment = Object.freeze({ text: reading, language: 'Japanese' });
  return [0, 1].map((attempt) => synthesisRequest(segment, settings, card, attempt));
}

test('katakana first attempts regenerate as selected hiragana, including former duplicate payloads', () => {
  for (const [japanese, reading] of [['ボウル', 'ぼうる'], ['タオル', 'たおる'],
    ['スマートフォン', 'すまーとふぉん'], ['ティッシュ', 'てぃっしゅ']]) {
    const [first, retry] = pair(japanese, reading);
    assert.equal(first.input.text, `${japanese}。`);
    assert.equal(retry.input.text, `${reading}。`);
    assert.notDeepEqual(retry, first);
    assert.equal(retry.input.voice, first.input.voice);
    assert.equal(retry.input.language_type, 'Japanese');
  }
});

test('hiragana first attempts regenerate as equivalent katakana without replacing the selected reading', () => {
  for (const [japanese, reading, retryText] of [
    ['茶碗', 'ちゃわん', 'チャワン。'], ['お椀', 'おわん', 'オワン。'],
    ['碗', 'わん', 'ワン。'], ['椀', 'わん', 'ワン。'],
    ['生物', 'なまもの', 'ナマモノ。'], ['すいとう', 'すいとう', 'スイトウ。'],
  ]) {
    const [first, retry] = pair(japanese, reading);
    assert.equal(first.input.text, `${reading}。`);
    assert.equal(retry.input.text, retryText);
    assert.equal(toHiragana(retry.input.text.slice(0, -1)), reading);
  }
});

test('reviewed kanji first attempts regenerate only as their selected kana', () => {
  for (const [japanese, reading] of [['本', 'ほん'], ['皿', 'さら'], ['机', 'つくえ']]) {
    const [first, retry] = pair(japanese, reading);
    assert.equal(first.input.text, `${japanese}。`);
    assert.equal(retry.input.text, `${reading}。`);
    assert.notEqual(first.input.text, retry.input.text);
  }
});

test('AI readings, mixed kana, long vowels and small kana retain their pronunciation through distinct retry', () => {
  for (const [japanese, reading, status] of [['ティッシュ', 'てぃっしゅ', 'ai'],
    ['まぐカップ', 'まぐかっぷ', 'matched'], ['ヴァイオリン', 'ゔぁいおりん', 'matched'],
    ['テスト・ケース', 'てすと・けーす', 'matched']]) {
    const [first, retry] = pair(japanese, reading, status);
    assert.notEqual(first.input.text, retry.input.text);
    assert.equal(toHiragana(first.input.text.slice(0, -1)), reading);
    assert.equal(toHiragana(retry.input.text.slice(0, -1)), reading);
    assert.deepEqual(Object.keys(retry.input).sort(), ['language_type', 'text', 'voice']);
  }
  const segment = { text: 'ボウル', language: 'Japanese' };
  assert.equal(synthesisRequest(segment, settings, undefined, 1).input.text, 'ぼうる。');
});

test('retry payload is deterministic across repeated calls and never returns to the original payload', () => {
  const card = { japanese: 'タオル', reading: 'たおる', dictionaryStatus: 'matched' };
  const segment = { text: 'たおる', language: 'Japanese' };
  const first = synthesisRequest(segment, settings, card, 0);
  const retry = synthesisRequest(segment, settings, card, 1);
  for (const attempt of [1, 1, 2]) {
    const again = synthesisRequest(segment, settings, card, attempt);
    assert.deepEqual(again, retry);
    assert.notDeepEqual(again, first);
  }
});

test('Chinese payload remains unchanged on regeneration', () => {
  const segment = { text: '平假名。', language: 'Chinese' };
  const first = synthesisRequest(segment, settings, undefined, 0);
  assert.equal(first.input.text, segment.text);
  assert.equal(first.input.language_type, 'Chinese');
  assert.deepEqual(synthesisRequest(segment, settings, undefined, 1), first);
});

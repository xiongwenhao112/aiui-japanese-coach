import { kanaRomaji, toHiragana } from './pronunciation.js';
import { findWord } from './words.js';

export const SPEECH_VALIDATION_VERSION = 1;

// Full-string comparison, never substring/fuzzy matching. Normalizing script,
// spacing and punctuation must not turn an added sentence/repetition into a word.
export function speechTextKey(value) {
  if (typeof value !== 'string' || value.length > 240) return '';
  return toHiragana(value.normalize('NFKC')).replace(/[\s。．.,、!?！？「」『』“”"・]/g, '');
}

export function expectedSpeechTexts(reading, card) {
  const texts = [reading];
  // Only the displayed word's spelling belongs to this lesson. Examples,
  // translations, model alternatives and pronunciation notes are never accepted.
  if (card && toHiragana(card.reading) === toHiragana(reading) && typeof card.japanese === 'string') {
    texts.push(card.japanese);
  }
  const known = findWord(card || { reading });
  if (known?.reading === toHiragana(reading)) texts.push(known.japanese);
  return [...new Set(texts.map(speechTextKey).filter(Boolean))].sort();
}

export function speechTranscript(result) {
  const choices = result?.choices;
  if (!Array.isArray(choices) || choices.length !== 1 ||
      typeof choices[0]?.message?.content !== 'string' ||
      (choices[0].finish_reason && choices[0].finish_reason !== 'stop')) {
    const error = new Error('发音核验响应异常（V2），请重试。');
    error.code = 'SPEECH_VERIFICATION_FORMAT';
    throw error;
  }
  return speechTextKey(choices[0].message.content);
}

export function validateSpeechTranscript(result, expected) {
  const transcript = speechTranscript(result);
  if (!transcript || !expected.includes(transcript)) {
    const error = new Error('这段发音与词卡不一致，请重试。');
    error.code = 'JAPANESE_CONTENT_MISMATCH';
    throw error;
  }
}

// Only a literal long-mark position may differ. The strings retain every mora,
// consonant, small kana and suffix; adjacent ou/ei are never normalized globally.
// Dictionary identity is still required by the caller: this is not permission
// to accept unrelated homophones or infer a word's intended vowel length.
export function sameLongVowelReading(left, right) {
  const a = toHiragana(left), b = toHiragana(right);
  if (!a || a.length !== b.length || !/^[ぁ-ゖー]+$/.test(a) || !/^[ぁ-ゖー]+$/.test(b) ||
      !kanaRomaji(a) || !kanaRomaji(b)) return false;
  const vowels = { a: 'あ', i: 'い', u: 'う', e: 'えい', o: 'おう' };
  for (let index = 0; index < a.length; index++) {
    if (a[index] === b[index]) continue;
    if (a[index] !== 'ー' && b[index] !== 'ー') return false;
    // Do not move a mark across adjacent morae (こーう / こうー). Its
    // preceding syllable must be identically written in both licensed readings.
    if (index === 0 || a[index - 1] !== b[index - 1]) return false;
    const marked = a[index] === 'ー' ? a : b;
    const explicit = a[index] === 'ー' ? b[index] : a[index];
    // Validate the full preceding syllable (including contracted/foreign kana),
    // so standalone small kana, ん, っ and another ー cannot supply a vowel.
    const previous = kanaRomaji(marked.slice(0, index)).slice(-1);
    if (!vowels[previous]?.includes(explicit)) return false;
  }
  return true;
}

function dictionaryIdentity(key, entryId, sense) {
  const parts = typeof key === 'string' && /^(\d+):(\d+):(\d+)$/.exec(key);
  return !!parts && typeof entryId === 'string' && parts[1] === entryId &&
    Number.isInteger(sense) && sense >= 0 && Number(parts[3]) === sense;
}

export function sameDictionaryPronunciation(candidate, card, reading, transcript) {
  if (card?.dictionaryStatus !== 'matched' || !candidate || !transcript ||
      !dictionaryIdentity(card.dictionaryCandidate, card.dictionaryEntryId, card.dictionarySense) ||
      !dictionaryIdentity(candidate.key, candidate.entryId, candidate.sense) ||
      candidate.entryId !== card.dictionaryEntryId || candidate.sense !== card.dictionarySense) return false;
  // lookup currently uses the exact full query. Repeat that gate here so a
  // future reading-hint fallback cannot certify an added sentence or another word.
  if (speechTextKey(candidate.japanese) !== transcript && speechTextKey(candidate.reading) !== transcript) return false;
  const actual = toHiragana(candidate.reading), expected = toHiragana(reading);
  return !!expected && (actual === expected || sameLongVowelReading(actual, expected));
}

// Word readings, never example sentences, are the source of pronunciation.
export function toHiragana(value) {
  return typeof value === 'string'
    ? value.trim().replace(/[\u30a1-\u30f6]/g, (kana) => String.fromCharCode(kana.charCodeAt(0) - 0x60))
    : '';
}

const kana = {};
for (const [characters, sounds] of [
  ['あいうえお', ['a', 'i', 'u', 'e', 'o']],
  ['かきくけこ', ['ka', 'ki', 'ku', 'ke', 'ko']],
  ['がぎぐげご', ['ga', 'gi', 'gu', 'ge', 'go']],
  ['さしすせそ', ['sa', 'shi', 'su', 'se', 'so']],
  ['ざじずぜぞ', ['za', 'ji', 'zu', 'ze', 'zo']],
  ['たちつてと', ['ta', 'chi', 'tsu', 'te', 'to']],
  ['だぢづでど', ['da', 'ji', 'zu', 'de', 'do']],
  ['なにぬねの', ['na', 'ni', 'nu', 'ne', 'no']],
  ['はひふへほ', ['ha', 'hi', 'fu', 'he', 'ho']],
  ['ばびぶべぼ', ['ba', 'bi', 'bu', 'be', 'bo']],
  ['ぱぴぷぺぽ', ['pa', 'pi', 'pu', 'pe', 'po']],
  ['まみむめも', ['ma', 'mi', 'mu', 'me', 'mo']],
  ['やゆよ', ['ya', 'yu', 'yo']],
  ['らりるれろ', ['ra', 'ri', 'ru', 're', 'ro']],
  ['わゐゑをゔ', ['wa', 'wi', 'we', 'o', 'vu']],
]) [...characters].forEach((character, index) => { kana[character] = sounds[index]; });
for (const [first, stem] of Object.entries({ き: 'ky', ぎ: 'gy', し: 'sh', じ: 'j', ち: 'ch', に: 'ny', ひ: 'hy', び: 'by', ぴ: 'py', み: 'my', り: 'ry' })) {
  for (const [last, vowel] of [['ゃ', 'a'], ['ゅ', 'u'], ['ょ', 'o']]) kana[first + last] = stem + vowel;
}
Object.assign(kana, { ふぁ: 'fa', ふぃ: 'fi', ふぇ: 'fe', ふぉ: 'fo', てぃ: 'ti', でぃ: 'di',
  とぅ: 'tu', どぅ: 'du', うぃ: 'wi', うぇ: 'we', うぉ: 'wo', しぇ: 'she', じぇ: 'je', ちぇ: 'che',
  つぁ: 'tsa', つぃ: 'tsi', つぇ: 'tse', つぉ: 'tso', ゔぁ: 'va', ゔぃ: 'vi', ゔぇ: 've', ゔぉ: 'vo' });
const macrons = { a: 'ā', i: 'ī', u: 'ū', e: 'ē', o: 'ō' };

// Conservative Hepburn fallback: preserve written adjacent vowels (ou, ei),
// use macrons for explicit ー. No morphological or pitch-accent inference.
export function kanaRomaji(value) {
  const reading = toHiragana(value);
  let output = '';
  let doubled = false;
  for (let index = 0; index < reading.length; index++) {
    const character = reading[index];
    if (character === 'っ') {
      if (doubled) return '';
      doubled = true;
      continue;
    }
    if (character === 'ー') {
      const vowel = output[output.length - 1];
      if (doubled || !macrons[vowel]) return '';
      output = output.slice(0, -1) + macrons[vowel];
      continue;
    }
    if (/\s|・/.test(character)) {
      if (doubled) return '';
      output += ' ';
      continue;
    }
    if (character === 'ん') {
      if (doubled) return '';
      output += /^[あいうえおやゆよ]/.test(reading.slice(index + 1)) ? "n'" : 'n';
      continue;
    }
    const pair = reading.slice(index, index + 2);
    const sound = kana[pair] || kana[character];
    if (!sound) return '';
    if (doubled) {
      if (!/^[kcstphfbjgzd]/.test(sound)) return '';
      output += sound.startsWith('ch') ? 't' : sound[0];
      doubled = false;
    }
    output += sound;
    if (kana[pair]) index++;
  }
  return doubled ? '' : output.trim();
}

function romanKey(value) {
  return value.toLowerCase().replace(/’/g, "'").replace(/[\s-]/g, '')
    .replace(/[āīūēō]/g, (letter) => ({ ā: 'aa', ī: 'ii', ū: 'uu', ē: 'ee', ō: 'oo' })[letter])
    .replace(/ou/g, 'oo');
}

export function alignRomaji(reading, value) {
  const fallback = kanaRomaji(reading);
  if (!fallback) return '暂缺';
  const candidate = typeof value === 'string' ? value.trim() : '';
  return /^[a-zāīūēō'’\s-]+$/i.test(candidate) && romanKey(candidate) === romanKey(fallback)
    ? candidate : fallback;
}

export function cleanSoundHint(value) {
  if (typeof value !== 'string') return '暂缺';
  const hint = value.replace(/（[^）]*）|\([^)]*\)/g, '').trim();
  return hint.length <= 40 && /^[\u3400-\u9fff\s·・-]+$/.test(hint) &&
    !/拉长|停顿|停一拍|读音|发音|谐音|翻译|错误|说明/.test(hint) ? hint : '暂缺';
}

export function rhythmNote(reading) {
  return [reading.includes('ー') ? 'ー长音两拍' : '', reading.includes('っ') ? 'っ停一拍' : '',
    reading.includes('ん') ? 'ん鼻音占一拍' : ''].filter(Boolean).join('；') || '谐音辅助记忆，以日语发音为准';
}

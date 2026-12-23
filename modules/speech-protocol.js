import { findWord } from './words.js';
import { toHiragana } from './pronunciation.js';

const ENDPOINTS = {
  cn: 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
  intl: 'https://dashscope-intl.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
};
const LESSON = /^平假名：([\u3041-\u3096\sー・]+)。罗马音：(暂缺|[a-zA-Z\u00c0-\u024f\s'’\-]+)。近似中文读音：([\u3400-\u9fff\s·・（）()，、\-]+)。$/;

export function validateText(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    if ((text.length <= 80 && /^[\u3041-\u3096\u30a1-\u30fa\sー・]+$/.test(text)) ||
        (text.length <= 240 && LESSON.test(text))) return text;
  }
  throw new Error('需要1到80字的日语假名，或不超过240字的三段学习讲解。');
}

export function speechSegments(value) {
  const text = validateText(value);
  const lesson = text.match(LESSON);
  if (!lesson) return [{ text, language: 'Japanese' }];
  const [, reading, romaji, approximate] = lesson;
  const roman = romaji === '暂缺'
    ? { text: '暂缺', language: 'Chinese' } : { text: reading, language: 'Japanese' };
  return [
    { text: '平假名。', language: 'Chinese' }, { text: reading, language: 'Japanese' },
    { text: '罗马音。', language: 'Chinese' }, roman,
    { text: '近似中文读音。', language: 'Chinese' }, { text: approximate, language: 'Chinese' },
  ];
}

export function synthesisRequest(segment, settings, card, attempt = 0) {
  const japanese = segment.language === 'Japanese';
  const known = japanese && card?.dictionaryStatus !== 'ai' ? findWord(card?.dictionaryStatus === 'matched'
    ? { japanese: card.japanese } : card || { reading: segment.text }) : null;
  // The UI teaches the kana reading. The TTS receives the reviewed ordinary
  // spelling for edited words. New dictionary words use the selected kana:
  // ambiguous kanji (e.g. 生物) must not let TTS choose a different reading.
  // Regeneration must change the written input while retaining the selected
  // reading. A written katakana word must not regenerate as identical katakana.
  const reviewed = known?.reading === segment.text;
  const writtenKana = typeof card?.japanese === 'string' && /^[\u3041-\u3096\u30a1-\u30f6ー・\s]+$/.test(card.japanese) &&
    toHiragana(card.japanese) === toHiragana(segment.text) ? card.japanese : '';
  const firstSpelling = reviewed ? known.japanese : writtenKana || segment.text;
  const selectedKana = toHiragana(segment.text);
  const retrySpelling = firstSpelling === selectedKana
    ? selectedKana.replace(/[\u3041-\u3096]/g, (kana) => String.fromCharCode(kana.charCodeAt(0) + 0x60))
    : selectedKana;
  const spelling = attempt ? retrySpelling : firstSpelling;
  return {
    model: settings.model || 'qwen3-tts-flash', input: {
      text: japanese ? `${spelling}。` : segment.text,
      voice: settings.voice || 'Cherry',
      language_type: segment.language,
    },
  };
}

export function speechVerificationEndpoint(settings) {
  return new URL('/compatible-mode/v1/chat/completions', speechEndpoint(settings)).href;
}

export function speechVerificationRequest(audioUrl) {
  return { model: 'qwen3-asr-flash', messages: [{ role: 'user', content: [{
    type: 'input_audio', input_audio: { data: audioUrl },
  }] }], stream: false, asr_options: { language: 'ja', enable_itn: false } };
}

export function japaneseDurationLimit(reading) {
  const morae = reading.replace(/[ぁぃぅぇぉゃゅょゎゕゖ\s・]/g, '').length;
  // A generous anomaly bound, not a pronunciation correctness score.
  return Math.max(1.5, morae * 0.45 + 0.6);
}

export function speechEndpoint(settings) {
  const endpoint = new URL(ENDPOINTS[settings.region] || ENDPOINTS.cn);
  if (settings.apiHost) {
    const host = String(settings.apiHost).trim().replace(/^https:\/\//, '').replace(/\/$/, '');
    const region = settings.region === 'intl' ? 'ap-southeast-1' : 'cn-beijing';
    if (!/^[a-zA-Z0-9-]+\.(?:cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/.test(host) || !host.endsWith(`.${region}.maas.aliyuncs.com`)) {
      throw new Error('请填写与密钥地域一致的百炼业务空间 API Host。');
    }
    endpoint.hostname = host;
  }
  return endpoint.href;
}

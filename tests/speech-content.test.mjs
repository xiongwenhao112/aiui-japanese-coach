import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBailianSpeech } from '../modules/bailian-speech.js';
import { expectedSpeechTexts, validateSpeechTranscript } from '../modules/speech-validation.js';
import { speechVerificationEndpoint } from '../modules/speech-protocol.js';
import { buildLessonText, WORDS } from '../modules/words.js';
import { readPcmWav } from '../modules/wav.js';
import { pcmWav } from './wav-fixture.mjs';
import { realDictionary } from './dictionary-fixture.mjs';

const settings = { apiKey: 'test-key', requestIntervalMs: 0 };
const result = (content) => ({ choices: [{ finish_reason: 'stop', message: { content } }] });
const phone = { japanese: 'スマートフォン', reading: 'すまーとふぉん', romaji: 'sumātofon',
  chinesePronunciation: '苏玛托佛恩', dictionaryStatus: 'matched' };

function provider(transcripts) {
  const tts = [], asr = [];
  let japaneseCount = 0;
  return { tts, asr, async request(url, options) {
    if (url.endsWith('/chat/completions')) {
      asr.push(JSON.parse(options.body));
      const text = typeof transcripts === 'function' ? transcripts(asr.length) : transcripts[Math.min(asr.length - 1, transcripts.length - 1)];
      return Response.json(result(text));
    }
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      tts.push(body);
      if (body.input.language_type === 'Japanese') japaneseCount++;
      return Response.json({ output: { audio: { url: `https://test.oss-cn-beijing.aliyuncs.com/${body.input.language_type}-${japaneseCount}.wav` } } });
    }
    // Deliberately short: the old length-only gate would let the sentence play.
    return new Response(pcmWav([url.includes('Japanese') ? japaneseCount * 100 : 10]));
  } };
}

test('all curated and unseen words use full transcript equality, rejecting added sentences and repetition', () => {
  const cards = [...WORDS, phone,
    { japanese: '電子顕微鏡', reading: 'でんしけんびきょう' },
    { japanese: '生物', reading: 'なまもの' },
    { japanese: 'トルクレンチ', reading: 'とるくれんち', dictionaryStatus: 'ai' }];
  for (const card of cards) {
    const expected = expectedSpeechTexts(card.reading, card);
    for (const valid of [card.japanese, card.reading, `「${card.japanese}。」`]) validateSpeechTranscript(result(valid), expected);
    for (const extra of [`これは${card.japanese}です。`, `${card.japanese}です。`, `${card.japanese}、${card.japanese}。`, `${card.reading}の読み方です。`]) {
      assert.throws(() => validateSpeechTranscript(result(extra), expected), { code: 'JAPANESE_CONTENT_MISMATCH' });
    }
  }
  validateSpeechTranscript(result('ｽﾏｰﾄﾌｫﾝ。'), expectedSpeechTexts(phone.reading, phone));
  assert.throws(() => validateSpeechTranscript(result('スマホ。'), expectedSpeechTexts(phone.reading, phone)), /不一致/);
});

test('short hallucinated phone sentence is discarded; retry is checked and plays exactly one Japanese word', async () => {
  const upstream = provider(['スマートフォンです。', 'スマートフォン。']);
  const speech = createBailianSpeech(settings, upstream.request);
  const audio = readPcmWav(await speech.synthesize(buildLessonText(phone), undefined, phone));
  const japanese = upstream.tts.filter(({ input }) => input.language_type === 'Japanese');
  assert.deepEqual(japanese.map(({ input }) => input.text), ['スマートフォン。', 'すまーとふぉん。']);
  assert.equal(upstream.asr.length, 2);
  const pcm = new DataView(audio.pcm.buffer, audio.pcm.byteOffset, audio.pcm.byteLength);
  assert.equal(audio.pcm.byteLength, 2);
  assert.equal(pcm.getInt16(0, true), 200);
  assert(upstream.tts.every(({ input }) => input.language_type === 'Japanese'));
  assert(upstream.asr.every(({ messages, asr_options }) => messages.length === 1 &&
    messages[0].content.length === 1 && messages[0].content[0].type === 'input_audio' && asr_options.language === 'ja'));
  const count = upstream.tts.length;
  await speech.synthesize(buildLessonText(phone), undefined, phone);
  assert.equal(upstream.tts.length, count);
  assert.equal(upstream.asr.length, 2, 'Verified replay must not repeat synthesis or ASR');
});

test('a repeated failure never enters cache and does not fall back to unverified speech', async () => {
  const upstream = provider(['スマートフォンを使っています。']);
  const speech = createBailianSpeech(settings, upstream.request);
  for (let i = 0; i < 2; i++) await assert.rejects(speech.synthesize(phone.reading, undefined, phone), /不一致/);
  assert.equal(upstream.tts.length, 4);
  assert.equal(upstream.asr.length, 4);
});

test('malformed or truncated transcripts cannot certify a clip', () => {
  for (const value of [null, {}, { choices: [] }, { choices: [{ message: { content: [] } }] },
    { choices: [{ finish_reason: 'length', message: { content: 'スマートフォン' } }] }]) {
    assert.throws(() => validateSpeechTranscript(value, expectedSpeechTexts(phone.reading, phone)), /V2/);
  }
  assert.throws(() => validateSpeechTranscript(result(''), expectedSpeechTexts(phone.reading, phone)), /不一致/);
});

test('cancelled or stalled content checks cannot play/cache late results or silently skip verification', async () => {
  let resolveAsr;
  let calls = 0;
  const upstream = provider(['スマートフォン']);
  const request = (url, options) => {
    if (!url.endsWith('/chat/completions')) return upstream.request(url, options);
    calls++;
    return new Promise((resolve) => { resolveAsr = resolve; });
  };
  const speech = createBailianSpeech({ ...settings, requestTimeoutMs: 20 }, request);
  await assert.rejects(speech.synthesize(phone.reading, undefined, phone), /超时（V1）/);
  resolveAsr(Response.json(result('スマートフォン')));
  const controller = new AbortController();
  const next = speech.synthesize(phone.reading, controller.signal, phone);
  const rejection = assert.rejects(next, { name: 'AbortError' });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await rejection;
  resolveAsr(Response.json(result('スマートフォン')));
  assert.equal(calls, 2);
  assert.equal(upstream.tts.length, 1, 'Retry reuses synthesis but must repeat the unfinished ASR check');
  assert.equal(speech.canPrepareLocally(phone.reading, phone), false, 'Late ASR results cannot mark cancelled audio ready');
});

test('verification uses the configured same-region host and keeps its errors private', async (context) => {
  assert.equal(speechVerificationEndpoint({ region: 'cn', apiHost: 'llm-test.cn-beijing.maas.aliyuncs.com' }),
    'https://llm-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions');
  const upstream = provider([]), logs = [];
  context.mock.method(console, 'warn', (...items) => logs.push(items.join(' ')));
  for (const mode of ['network', 'permissions', 'format']) {
    const request = (url, options) => {
      if (!url.endsWith('/chat/completions')) return upstream.request(url, options);
      if (mode === 'network') throw new Error('secret-key https://private.example/?Signature=secret');
      return Promise.resolve(mode === 'permissions' ? Response.json({}, { status: 403 }) : Response.json({ choices: [] }));
    };
    await assert.rejects(createBailianSpeech(settings, request).synthesize(phone.reading, undefined, phone), (error) => {
      assert.match(error.message, /V[12]/);
      assert.doesNotMatch(error.message, /secret|Signature/);
      return true;
    });
  }
  assert.doesNotMatch(logs.join(' '), /secret|Signature/);
});

test('legitimate spelling variants use full dictionary identity; other readings/senses and sentences stay rejected', async () => {
  const dictionary = realDictionary();
  const [candidate] = await dictionary.lookup('生物', 'なまもの');
  const card = { japanese: '生物', reading: 'なまもの', dictionaryStatus: 'matched',
    dictionaryCandidate: candidate.key, dictionaryEntryId: candidate.entryId, dictionarySense: candidate.sense };
  const variant = provider(['生もの。']);
  await createBailianSpeech(settings, variant.request, {}, dictionary).synthesize(card.reading, undefined, card);
  assert.equal(variant.asr.length, 1, 'A dictionary-confirmed alternate spelling must not trigger regeneration');
  for (const wrong of ['生ものです。', '生もの生もの', 'せいぶつ']) {
    const upstream = provider([wrong]);
    await assert.rejects(createBailianSpeech(settings, upstream.request, {}, dictionary)
      .synthesize(card.reading, undefined, card), /不一致/);
  }
});

test('JMdict bowl long-mark variants pass whole-word verification in either direction without regeneration', async () => {
  const dictionary = realDictionary();
  for (const [japanese, reading, transcript] of [['ボウル', 'ぼうる', 'ボール。'], ['ボール', 'ぼーる', 'ボウル。']]) {
    const candidate = (await dictionary.lookup(japanese, reading)).find((item) => item.entryId === '1123750' && item.sense === 0);
    assert(candidate, 'The full dictionary must explicitly license the selected bowl spelling');
    const card = { japanese, reading, dictionaryStatus: 'matched', dictionaryCandidate: candidate.key,
      dictionaryEntryId: candidate.entryId, dictionarySense: candidate.sense };
    const upstream = provider([transcript]);
    const speech = createBailianSpeech(settings, upstream.request, {}, dictionary);
    await speech.synthesize(reading, undefined, card);
    assert.equal(upstream.tts.length, 1);
    assert.equal(upstream.asr.length, 1);
    await speech.synthesize(reading, undefined, card);
    assert.equal(upstream.tts.length, 1, 'Only the verified clip may be cached');
  }
});

test('dictionary variants cannot admit cross-entry homophones, added text or a reading-hint fallback', async () => {
  const dictionary = realDictionary();
  const [streetlight] = await dictionary.lookup('街灯', 'がいとう');
  const streetCard = { japanese: '街灯', reading: 'がいとう', dictionaryStatus: 'matched',
    dictionaryCandidate: streetlight.key, dictionaryEntryId: streetlight.entryId, dictionarySense: streetlight.sense };
  const homophone = provider(['外套']);
  await assert.rejects(createBailianSpeech(settings, homophone.request, {}, dictionary)
    .synthesize(streetCard.reading, undefined, streetCard), /不一致/);

  const bowl = (await dictionary.lookup('ボウル', 'ぼうる')).find((item) => item.entryId === '1123750');
  const alternate = (await dictionary.lookup('ボール', 'ぼーる')).find((item) => item.entryId === '1123750');
  const card = { japanese: 'ボウル', reading: 'ぼうる', dictionaryStatus: 'matched',
    dictionaryCandidate: bowl.key, dictionaryEntryId: bowl.entryId, dictionarySense: bowl.sense };
  // A future lookup implementation must not certify whatever candidate is
  // returned by the reading hint when the full transcript did not match it.
  const readingFallback = { lookup: async () => [alternate] };
  for (const transcript of ['ボールです。', 'ボール、ボール。', '別の言葉']) {
    const upstream = provider([transcript]);
    const speech = createBailianSpeech(settings, upstream.request, {}, readingFallback);
    await assert.rejects(speech.synthesize(card.reading, undefined, card), /不一致/);
    assert.equal(upstream.asr.length, 2, 'Both attempts must be checked and rejected');
    assert.equal(speech.canPrepareLocally(card.reading, card), false);
  }
});

test('dictionary verification outage or cancellation never converts an unverified variant into playable audio', async () => {
  const card = { ...phone, dictionaryCandidate: '1:0:0', dictionaryEntryId: '1', dictionarySense: 0 };
  const upstream = provider(['別の表記']);
  const offline = { lookup: async () => { throw new Error('在线查词超时，请重试。'); } };
  await assert.rejects(createBailianSpeech(settings, upstream.request, {}, offline)
    .synthesize(card.reading, undefined, card), /查词超时/);
  const controller = new AbortController();
  let resolveLookup;
  const dictionary = { lookup: () => new Promise((resolve) => { resolveLookup = resolve; }) };
  const speech = createBailianSpeech(settings, upstream.request, {}, dictionary);
  const pending = speech.synthesize(card.reading, controller.signal, card);
  const rejection = assert.rejects(pending, { name: 'AbortError' });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(); await rejection;
  resolveLookup([]);
});

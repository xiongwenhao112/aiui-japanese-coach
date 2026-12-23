import { boundedPreparation } from './preparation.js';
import { alignRomaji, toHiragana } from './pronunciation.js';
import { readPcmWav, MAX_AUDIO_BYTES } from './wav.js';
import { japaneseDurationLimit } from './speech-protocol.js';

const text = (value, max) => typeof value === 'string' && value.trim().length > 0
  && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const meaningKey = value => String(value || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const nameKey = value => String(value || '').normalize('NFKC').trim();
const cancelled = () => Object.assign(new Error('操作已取消'), { name: 'AbortError' });
const failure = (code = 'SUPPLEMENT_UNAVAILABLE') => Object.assign(new Error(code === 'WORD_MISMATCH'
  ? '词条需要重新核对，点选重试。' : code === 'INCOMPLETE_EVIDENCE'
    ? '物品信息不完整，请返回首页重新拍照。' : 'AI补充暂未准备成功，点选重试。'), { code });

// AI records have their own identity and version. They never enter the JMdict
// candidate validator and can never turn into dictionaryStatus: matched.
export function supplementItem(card) {
  if (card?.dictionaryStatus !== 'ai' || !text(card.japanese, 40) || !text(card.reading, 40)
    || !/[\u3041-\u3096\u30a1-\u30fa\u3400-\u9fff]/.test(card.japanese)
    || !/^[\u3041-\u3096ー]+$/.test(card.reading) || !text(card.chinese, 40)
    || !/[\u3400-\u9fff]/.test(card.chinese) || !text(card.meaning, 160)
    || !text(card.objectDescription, 160) || alignRomaji(card.reading, '') === '暂缺') return null;
  if (/^[\u3041-\u3096\u30a1-\u30faー]+$/.test(card.japanese) && toHiragana(card.japanese) !== card.reading) return null;
  const lookupNames = Array.isArray(card.lookupNames) ? [...new Set(card.lookupNames
    .filter(value => text(value, 40)).map(nameKey))].slice(0, 2) : [];
  return { id: String(card.id || 'word'), japanese: nameKey(card.japanese), reading: card.reading,
    chinese: card.chinese.trim(), meaning: card.meaning.trim(), objectDescription: card.objectDescription.trim(), lookupNames };
}

export function validSupplement(record, item) {
  if (!record || record.source !== 'ai' || record.contentVersion !== 1 || !/^ai:[a-f0-9]{64}$/.test(record.id || '')
    || record.audioPath !== `/v1/supplements/${record.id.slice(3)}/audio`
    || !['native', 'prebuilt', 'verified-tts'].includes(record.audioSource)
    || !Number.isSafeInteger(record.validationVersion) || record.validationVersion < 1
    || !text(record.japanese, 40) || !text(record.reading, 40) || !text(record.chinese, 40)
    || !text(record.meaning, 160) || !text(record.objectDescription, 160)
    || !Array.isArray(record.lookupNames) || record.lookupNames.length > 2 || !record.lookupNames.every(v => text(v, 40))) return false;
  return Boolean(item && record.reading === item.reading && meaningKey(record.meaning) === meaningKey(item.meaning)
    && nameKey(record.chinese) === nameKey(item.chinese)
    && [record.japanese, ...record.lookupNames].map(nameKey).includes(nameKey(item.japanese)));
}

export function supplementCard(record, card) {
  return { ...card, japanese: record.japanese, reading: record.reading, chinese: record.chinese,
    meaning: record.meaning, objectDescription: record.objectDescription, lookupNames: [...record.lookupNames],
    romaji: alignRomaji(record.reading, ''), dictionaryStatus: 'ai', dictionarySource: 'AI补充',
    dictionaryCandidate: '', dictionaryEntryId: '', dictionarySense: null, dictionaryPos: [],
    partOfSpeech: '名词', supplementKey: record.id, supplementVersion: record.contentVersion,
    needsChoose: false, pronunciationNote: 'AI补充，词义与读音仅供参考' };
}

export function createSupplements(settings, request = (...args) => fetch(...args)) {
  if (!settings?.endpoint) return null;
  const endpoint = new URL(settings.endpoint);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('AI补充需要有效的HTTPS地址。');
  }
  const controllers = new Set();
  async function owned(parent, timeout, work) {
    const controller = new AbortController();
    controllers.add(controller);
    const cancel = () => controller.abort();
    parent?.addEventListener('abort', cancel);
    if (parent?.aborted) controller.abort();
    try { return await boundedPreparation(work, controller.signal, timeout, 'AI补充准备超时，点选重试。'); }
    finally { controllers.delete(controller); parent?.removeEventListener('abort', cancel); controller.abort(); }
  }
  async function post(body, signal) {
    const response = await request(endpoint.href, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiVersion: 1, ...body }), signal, timeout: settings.timeoutMs || 25000 });
    if (signal.aborted) throw cancelled();
    if (!response?.ok) throw failure([409, 422].includes(response?.status) ? 'WORD_MISMATCH' : undefined);
    const result = await response.json();
    if (signal.aborted) throw cancelled();
    if (result?.apiVersion !== 1 || result.contentVersion !== 1) throw failure();
    return result;
  }
  return {
    async lookup(cards, parent) {
      const accepted = new Map();
      const items = cards.map(supplementItem).filter(Boolean);
      if (!items.length) return accepted;
      try { await owned(parent, settings.lookupTimeoutMs || 4000, async signal => {
        const encoder = new TextEncoder();
        for (let offset = 0; offset < items.length;) {
          const batch = [];
          while (offset < items.length && batch.length < 10) {
            const next = items[offset];
            if (encoder.encode(JSON.stringify({ apiVersion: 1, action: 'lookup', items: [...batch, next] })).length > 16 * 1024) break;
            batch.push(next); offset++;
          }
          if (!batch.length) { offset++; continue; }
          const body = await post({ action: 'lookup', items: batch }, signal);
          if (!Array.isArray(body.results) || body.results.length > batch.length) throw failure();
          const ids = new Set();
          for (const result of body.results) {
            if (!result || ids.has(result.id)) throw failure();
            ids.add(result.id);
          }
          for (const item of batch) {
            const result = body.results.find(row => row.id === item.id);
            if (result?.status === 'hit' && validSupplement(result.record, item)) accepted.set(item.id, result.record);
          }
        }
      }); } catch (error) {
        if (parent?.aborted || error?.name === 'AbortError') throw error;
        // Formal dictionary lookup has already succeeded. An unavailable
        // optional cache is not evidence that the formal dictionary is empty.
      }
      return accepted;
    },
    async prepare(card, parent) {
      const item = supplementItem(card);
      if (!item) throw failure('INCOMPLETE_EVIDENCE');
      return owned(parent, settings.timeoutMs || 25000, async signal => {
        const body = await post({ action: 'prepare', item }, signal);
        if (body.status !== 'ready' || !validSupplement(body.record, item)) throw failure('WORD_MISMATCH');
        const response = await request(new URL(body.record.audioPath, endpoint).href,
          { method: 'GET', responseType: 'arraybuffer', signal, timeout: settings.timeoutMs || 25000 });
        if (signal.aborted) throw cancelled();
        if (!response?.ok || response.headers?.get('X-Supplement-Id') !== body.record.id
          || response.headers?.get('X-Supplement-Version') !== String(body.record.contentVersion)
          || response.headers?.get('X-Speech-Validation') !== String(body.record.validationVersion)
          || !/^audio\/(?:wav|x-wav)(?:;|$)/i.test(response.headers?.get('Content-Type') || '')
          || Number(response.headers?.get('Content-Length')) > MAX_AUDIO_BYTES) throw failure();
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (signal.aborted) throw cancelled();
        if (!bytes.length || bytes.length > MAX_AUDIO_BYTES) throw failure();
        const wav = readPcmWav(bytes);
        const seconds = wav.pcm.length / wav.blockAlign / wav.sampleRate;
        if (!Number.isFinite(seconds) || seconds < 0.2 || seconds > japaneseDurationLimit(item.reading)) throw failure();
        return bytes;
      });
    },
    cancel() { for (const controller of controllers) controller.abort(); },
  };
}

import { boundedPreparation } from './preparation.js';

import { alignRomaji, toHiragana } from './pronunciation.js';
import { partOfSpeech } from './part-of-speech.js';

// Deterministic lexicon resolution for the first recognition pass.
//
// The service answers with one of three states per object:
//   hit       the dictionary evidence is decisive; no second model call
//   ambiguous candidates go to full dictionary verification and independent
//             text-only model selection using the original object evidence
//   miss      fall back to the existing model selection flow
//
// Network or format failures return null so callers keep the old behaviour.
// These bound one HTTP request, not how many objects may enter a lesson.
const RESOLVE_BATCH_ITEMS = 10;
const RESOLVE_BATCH_BYTES = 8 * 1024;
function uniqueResults(results, ids) {
  const grouped = new Map();
  for (const result of results) {
    if (result && ids.has(result.id)) grouped.set(result.id, grouped.has(result.id) ? null : result);
  }
  return grouped;
}

export function createLexiconResolver(settings, request = (...args) => fetch(...args)) {
  const endpoint = settings?.endpoint ? new URL(settings.endpoint) : null;
  if (!endpoint || endpoint.protocol !== 'https:') return null;

  return {
    async resolve(drafts, signal) {
      if (!Array.isArray(drafts) || !drafts.length) return null;
      let edition;
      const results = [];
      // A completed batch can survive a later transport failure. Only existing
      // identity/reading/visibility checks authorize these rows; there is no
      // partial flag that could turn an unchecked row into a dictionary hit.
      const retained = () => {
        const accepted = [...validatedResolutions({ edition, results }, drafts).values()];
        return accepted.length ? { edition, results: accepted } : null;
      };
      // One deadline and abort owner cover planning, headers and complete bodies
      // of every batch. Serial requests never multiply the per-scene concurrency
      // or renew the deadline. Unresolved IDs use the caller's normal fallback.
      try { return await boundedPreparation(async (requestSignal) => {
        const encoder = new TextEncoder();
        const batches = [];
        let items = [];
        for (const draft of drafts) {
          const item = { id: draft.id, reading: draft.reading, japanese: draft.japanese,
            chinese: draft.chinese, meaning: draft.meaning };
          if (encoder.encode(JSON.stringify({ items: [item] })).length > RESOLVE_BATCH_BYTES) return null;
          if (items.length && (items.length >= RESOLVE_BATCH_ITEMS ||
              encoder.encode(JSON.stringify({ items: [...items, item] })).length > RESOLVE_BATCH_BYTES)) {
            batches.push(items); items = [];
          }
          items.push(item);
        }
        if (items.length) batches.push(items);
        for (const batch of batches) {
          if (requestSignal.aborted) return null;
          const response = await request(endpoint.href, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ items: batch }), signal: requestSignal,
          });
          if (requestSignal.aborted) return null;
          if (!response || typeof response.ok !== 'boolean') return null;
          if (!response.ok) return retained();
          if (typeof response.json !== 'function') return null;
          let body;
          try { body = await response.json(); }
          catch (error) {
            // Invalid JSON is a protocol failure, not evidence that previous
            // batches can safely be combined with this response.
            if (error instanceof SyntaxError) return null;
            throw error;
          }
          if (requestSignal.aborted) return null;
          const ids = new Set(batch.map(item => item.id));
          if (!boundedText(body?.edition, 40) || !Array.isArray(body.results)
            || (edition !== undefined && body.edition !== edition)) return null;
          edition = body.edition;
          // Duplicates invalidate their own object; unknown IDs cannot affect
          // another batch or discard a valid sibling's dictionary evidence.
          for (const result of uniqueResults(body.results, ids).values()) if (result) results.push(result);
        }
        return { edition, results };
      }, signal, settings.timeoutMs || 8000, '词条判定超时，请重试。'); }
      catch (error) {
        // User/page cancellation must never publish prior batches after exit.
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        const partial = retained();
        if (partial) return partial;
        throw error;
      }
    },
  };
}

const boundedText = (value, max) => typeof value === 'string' && value.trim().length > 0
  && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
export function validLexiconRow(row) {
  if (!row || typeof row !== 'object' || typeof row.key !== 'string' || !/^\d+:\d+:\d+$/.test(row.key)
    || row.key.length > 64) return false;
  const [entryId, readingIndex, sense] = row.key.split(':');
  if (![entryId, readingIndex, sense].every(value => Number.isSafeInteger(Number(value))) || Number(entryId) < 1
    || (row.entryId !== undefined && String(row.entryId) !== entryId)
    || (row.readingIndex !== undefined && row.readingIndex !== Number(readingIndex))
    || (row.sense !== undefined && row.sense !== Number(sense))) return false;
  return boundedText(row.japanese, 160) && boundedText(row.reading, 160)
    && /^[\u3041-\u3096ー・ ]+$/.test(row.reading) && alignRomaji(row.reading, '') !== '暂缺'
    && boundedText(row.glossZh, 160) && /[\u3400-\u9fff]/.test(row.glossZh)
    && boundedText(row.glossEn, 10000) && Array.isArray(row.pos) && row.pos.length <= 64
    && row.pos.every(tag => typeof tag === 'string' && tag.length <= 160) && row.pos.includes('n')
    && (row.fields === undefined || (Array.isArray(row.fields) && row.fields.length <= 32
      && row.fields.every(tag => typeof tag === 'string' && /^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(tag))))
    && (row.source === undefined || ['dictionary', 'JMdict', 'EDRDG JMdict'].includes(row.source));
}

// Validate each server result before it can bypass the normal verification
// path. Malformed or conflicting objects fall back independently; other valid
// objects still get their one-round-trip fast path. This checks the response
// identity, not whether the object was correctly recognized in the photograph.
export function validatedResolutions(answer, drafts) {
  const accepted = new Map();
  if (!boundedText(answer?.edition, 40) || !Array.isArray(answer.results)) return accepted;
  const ids = new Set(drafts.map(draft => draft.id));
  const grouped = uniqueResults(answer.results, ids);
  for (const draft of drafts) {
    const result = grouped.get(draft.id);
    if (!result) continue;
    if (draft.visible !== true || !Number.isFinite(draft.confidence) || draft.confidence < 0.7 || draft.confidence > 1) continue;
    if (result.status === 'hit' && validLexiconRow(result.row)
      && toHiragana(draft.reading) === result.row.reading) accepted.set(draft.id, result);
    if (result.status === 'ambiguous' && Array.isArray(result.candidates) && result.candidates.length > 0
      && result.candidates.length <= 3 && result.candidates.every(validLexiconRow)
      && new Set(result.candidates.map(row => row.key)).size === result.candidates.length) accepted.set(draft.id, result);
  }
  return accepted;
}

// A validated lexicon row carries everything a card needs. Derive display
// pronunciation and grammar from the actual reading/tags, not redundant labels.
function contextualChinese(gloss, recognized) {
  if (typeof gloss !== 'string' || typeof recognized !== 'string') return gloss;
  // Only an exact, complete semicolon-separated item of this selected sense
  // can narrow the display. Do not split explanations or guess from substrings.
  if (/[()（）\[\]【】]/.test(gloss)) return gloss;
  const items = gloss.split(/[;；]/).map(item => item.trim());
  const label = recognized.trim();
  return items.length > 1 && items.every(Boolean) && items.filter(item => item === label).length === 1
    ? label : gloss;
}

export function cardFromRow(row, draft, edition) {
  const [entryId, readingIndex, sense] = String(row.key || '').split(':');
  return {
    ...draft,
    id: draft.id,
    japanese: row.japanese,
    reading: row.reading,
    romaji: alignRomaji(row.reading, ''),
    chinese: contextualChinese(row.glossZh, draft.chinese),
    dictionaryGlossZh: row.glossZh,
    dictionaryGloss: row.glossEn,
    partOfSpeech: partOfSpeech(row.pos),
    dictionaryPos: Array.isArray(row.pos) ? row.pos : [],
    dictionaryFields: Array.isArray(row.fields) ? [...row.fields] : [],
    dictionaryStatus: 'matched',
    dictionaryCandidate: row.key,
    dictionaryEntryId: entryId || '',
    dictionarySense: Number.isInteger(Number(sense)) ? Number(sense) : 0,
    dictionaryEdition: edition,
    dictionarySource: 'EDRDG JMdict',
    audioPath: row.audio,
    verificationIssue: '',
    loadState: 'pending',
    loadError: '',
    loadIssue: '',
    needsChoose: false,
  };
}

// identify() sends two/three candidates here. A one-candidate ambiguous reply
// is not an authorized hit and uses full dictionary verification instead.
export function chooseCard(draft, candidates, edition) {
  return {
    ...draft,
    needsChoose: true,
    chooseCandidates: candidates.slice(0, 3).map((row) => ({ ...row, edition })),
    loadState: 'pending',
    loadError: '',
    loadIssue: '',
  };
}

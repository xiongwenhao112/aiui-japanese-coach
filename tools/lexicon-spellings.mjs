// Build-only spelling relations. The key remains entry:readingIndex:sense;
// spelling aliases are evidence for that exact row, never a Cartesian product.
import { entryCandidates, dictionaryKey } from '../modules/dictionary.js';

export function buildSpellingIndex(entry, entryId) {
  const result = new Map();
  const add = (candidate, value) => {
    if (typeof value !== 'string' || !value.trim()) return;
    const forms = result.get(candidate.key) || new Set();
    forms.add(value.normalize('NFKC'));
    result.set(candidate.key, forms);
  };
  // entryCandidates' literal path intentionally returns the requested spelling.
  // Exclude obsolete/rare/irregular/search-only k_ele forms before asking it.
  for (const [form, , tags] of entry.k) {
    if (tags.some(tag => ['oK', 'rK', 'iK', 'sK'].includes(tag))) continue;
    for (const candidate of entryCandidates(entry, entryId, form)) add(candidate, form);
  }
  for (const query of new Set(entry.r.map(([reading]) => dictionaryKey(reading)))) {
    for (const candidate of entryCandidates(entry, entryId, query)) {
      const readingIndex = Number(candidate.key.split(':')[1]);
      // This exact key was returned by the complete reading/sense restrictions.
      // A re_nokanji row receives only its own reading/canonical kana, while a
      // uk sense may also have a legal kanji form proven by the literal pass.
      add(candidate, candidate.japanese);
      add(candidate, candidate.reading);
      add(candidate, entry.r[readingIndex][0]);
    }
  }
  return new Map([...result].map(([key, forms]) => [key, [...forms].sort()]));
}

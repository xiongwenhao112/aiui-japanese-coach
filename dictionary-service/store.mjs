import { readFile } from 'node:fs/promises';
import { createDictionary, dictionaryBucket, entryCandidates } from '../modules/dictionary.js';

export async function openDictionaryStore() {
  const manifest = JSON.parse(await readFile(new URL('../assets/dictionary/manifest.json', import.meta.url)));
  if (manifest.entries < 200000 || manifest.partial) throw new Error('Full dictionary required');
  const info = Object.fromEntries(['name', 'edition', 'entries', 'readings', 'senses', 'surfaceKeys', 'license', 'buckets']
    .map((key) => [key, manifest[key]]));
  // Same spelling/reading/sense rules as the app, with no common-word whitelist.
  const dictionary = createDictionary(info, async (group, number) => {
    const module = await import(`../assets/dictionary/${group}-${String(number).padStart(3, '0')}.js`);
    return module.default();
  }, 32);
  dictionary.resolveIdentity = async (candidateKey, reading) => {
    if (!/^\d+:\d+:\d+$/.test(candidateKey) || typeof reading !== 'string') return null;
    const id = candidateKey.split(':')[0];
    const entries = await import(`../assets/dictionary/entries-${String(dictionaryBucket(id, info.buckets)).padStart(3, '0')}.js`);
    const entry = entries.default()[id];
    if (!entry) return null;
    return entryCandidates(entry, id, reading).find((candidate) => candidate.key === candidateKey && candidate.reading === reading) || null;
  };
  return dictionary;
}

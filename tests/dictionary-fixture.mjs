import { readFile } from 'node:fs/promises';
import { createBundledDictionary } from '../modules/dictionary-assets.js';

export const dictionaryRoot = new URL('../assets/dictionary/', import.meta.url);
export const dictionaryInfo = JSON.parse(await readFile(new URL('manifest.json', dictionaryRoot), 'utf8'));
export function realDictionary() {
  return createBundledDictionary();
}

// A small exact index for common lesson names. All original entries and
// homophones are copied; the complete dictionary remains the fallback.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WORDS } from '../modules/words.js';
import { dictionaryBucket, dictionaryKey } from '../modules/dictionary.js';

const root = resolve(import.meta.dirname, '..');
const info = JSON.parse(await readFile(resolve(root, 'assets/dictionary/manifest.json'), 'utf8'));
const data = { edition: info.edition, index: {}, entries: {} };
const queries = new Set(WORDS.flatMap((word) => [word.japanese, word.reading, ...word.aliases])
  .filter((name) => /[\u3041-\u30fa]/.test(name) || WORDS.some((word) => word.japanese === name)).map(dictionaryKey));
const cache = new Map();
async function read(group, key) {
  const number = dictionaryBucket(key, info.buckets);
  const name = `${group}-${String(number).padStart(3, '0')}.js`;
  if (!cache.has(name)) cache.set(name, (await import(pathToFileURL(resolve(root, 'assets/dictionary', name)))).default());
  return cache.get(name);
}
for (const query of queries) {
  const ids = (await read('index', query))[query] || [];
  data.index[query] = ids;
  for (const id of ids) data.entries[id] = (await read('entries', String(id)))[id];
}
await writeFile(resolve(root, 'modules/dictionary-hot.js'), `// Generated exact JMdict common-name index; EDRDG, CC BY-SA 4.0.\n// Full forms, readings, senses and restrictions are retained.\nexport default JSON.parse(${JSON.stringify(JSON.stringify(data))});\n`);
console.log(`常用词快速索引：${queries.size}个查询、${Object.keys(data.entries).length}条真实记录；完整词典不变。`);

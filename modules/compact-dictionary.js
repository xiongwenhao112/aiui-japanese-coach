import { createDictionary } from './dictionary.js';

export function findDictionaryIds(text, query) {
  // Only parse the matched line, never the whole index block.
  let low = 0; let high = text.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const start = mid > 0 ? text.lastIndexOf('\n', mid - 1) + 1 : 0;
    const tab = text.indexOf('\t', start);
    const end = text.indexOf('\n', tab);
    if (tab < start || end < tab) throw new Error('词典索引格式无效。');
    const key = text.slice(start, tab);
    if (key === query) return JSON.parse(text.slice(tab + 1, end));
    if (key < query) low = end + 1; else high = start;
  }
  return [];
}

export function createCompactDictionary(info, loaders) {
  let queue = Promise.resolve();
  function locate(group, key) {
    const starts = info.ranges[group];
    const value = group === 'entries' ? Number(key) : key;
    let low = 0; let high = starts.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (starts[mid] <= value) low = mid + 1; else high = mid;
    }
    return Math.max(0, low - 1);
  }
  function read(group, number) {
    // AIX and JSON.parse use native decoding; serialize loads to bound memory.
    const operation = queue.then(async () => {
      const started = Date.now();
      const module = await loaders[group][number]();
      const loaded = Date.now();
      const result = group === 'index' ? { text: module.default } : JSON.parse(module.default);
      console.info('[AIUI dictionary block]', JSON.stringify({ group, number, elapsedMs: Date.now() - started, importMs: loaded - started, parseMs: Date.now() - loaded }));
      return result;
    });
    queue = operation.catch(() => {});
    return operation;
  }
  // Full range index; no word whitelist or common-word shortcut is required.
  return createDictionary(info, read, 4, undefined, locate, (index, query) => findDictionaryIds(index.text, query));
}

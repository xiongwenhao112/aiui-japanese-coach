import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { loadChineseCorrections, applyChineseCorrection, enrichExistingLexiconRow, dictionaryFields, dictionarySpellings } from '../tools/lexicon-metadata.mjs';
import { buildSpellingIndex } from '../tools/lexicon-spellings.mjs';
import eyeEntries from '../assets/dictionary/entries-011.js';

const run = promisify(execFile);
const root = resolve(import.meta.dirname, '..');
const invoke = (script, args) => run(process.execPath, [join(root, 'tools', script), ...args], { cwd: root });
const lines = async path => (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
async function temp(t) { const path = await mkdtemp(join(tmpdir(), 'aiui-lexicon-data-')); t.after(() => rm(path, { recursive: true, force: true })); return path; }
const xml = `<?xml version="1.0"?><!DOCTYPE JMdict [<!ENTITY n "noun (common)"><!ENTITY aviat "aviation">]>
<!-- JMdict created: 2026-10-18 --><JMdict><entry><ent_seq>1030630</ent_seq>
<r_ele><reb>エレベーター</reb><re_pri>ichi1</re_pri></r_ele><r_ele><reb>エレベータ</reb></r_ele>
<sense><pos>&n;</pos><gloss>elevator</gloss><gloss>lift</gloss></sense>
<sense><field>&aviat;</field><gloss>elevator</gloss></sense></entry></JMdict>`;
const aviation = { key: '1030630:0:1', entryId: '1030630', sense: 1, japanese: 'エレベーター', reading: 'えれべーたー',
  spellings: ['えれべーたー', 'エレベーター'],
  pos: ['n'], fields: ['aviat'], glossEn: 'elevator', glossZh: '电梯', chineseSource: 'model',
  audio: 'wav/keep.wav', audioReady: true, romaji: 'erebētā', custom: 'preserve' };

test('JMdict domain codes retain official case, including Buddh/Christn/MA/Shinto', () => {
  assert.deepEqual(dictionaryFields(['aviat', 'Buddh', 'Christn', 'MA', 'Shinto']), ['aviat', 'Buddh', 'Christn', 'MA', 'Shinto']);
  assert.throws(() => dictionaryFields(['<script>']), /Invalid JMdict/);
});

test('JMdict export preserves per-sense fields and merge corrections beat generic/context model translations on rebuild', async t => {
  const dir = await temp(t), source = join(dir, 'source.gz'), base = join(dir, 'base'), merged = join(dir, 'merged');
  await writeFile(source, gzipSync(xml));
  await invoke('build-lexicon.mjs', ['--source', source, '--out', base]);
  const exported = await lines(join(base, 'lexicon.jsonl'));
  assert.equal(exported.length, 4);
  for (const row of exported) assert.deepEqual(row.fields, row.sense === 1 ? ['aviat'] : []);
  for (const row of exported) assert.deepEqual(row.spellings, row.key.split(':')[1] === '0'
    ? ['えれべーたー', 'エレベーター'] : ['えれべーた', 'エレベータ']);
  const glosses = join(dir, 'gloss.jsonl'), context = join(dir, 'context.jsonl'), audio = join(dir, 'audio');
  await writeFile(glosses, ['elevator; lift', 'elevator'].map(en => JSON.stringify({ en, zh: '电梯' })).join('\n'));
  await writeFile(context, JSON.stringify({ key: '1030630:0:1|elevator', zh: '客梯' }));
  await mkdir(join(audio, 'wav', exported[0].audio.split('/')[1]), { recursive: true });
  const audioFile = join(audio, exported[0].audio);
  await writeFile(audioFile, 'existing audio marker');
  const mergeArgs = ['--lexicon', join(base, 'lexicon.jsonl'), '--glosses', glosses, '--context', context, '--audio', audio, '--out', merged];
  await invoke('merge-lexicon.mjs', mergeArgs);
  const result = await lines(join(merged, 'lexicon.full.jsonl'));
  for (const row of result) {
    assert.deepEqual(row.fields, row.sense === 1 ? ['aviat'] : []);
    assert.deepEqual(row.spellings, exported.find(candidate => candidate.key === row.key).spellings);
    assert.equal(row.glossZh, row.sense === 1 ? '升降舵' : '电梯');
    assert.equal(row.chineseSource, row.sense === 1 ? 'dictionary-context-correction' : 'model');
    assert.equal(row.audio, exported.find(candidate => candidate.key === row.key).audio);
  }
  const before = await readFile(join(merged, 'lexicon.full.jsonl'), 'utf8');
  await invoke('merge-lexicon.mjs', mergeArgs);
  assert.equal(await readFile(join(merged, 'lexicon.full.jsonl'), 'utf8'), before);
  assert.equal(await readFile(audioFile, 'utf8'), 'existing audio marker');
  assert.equal(JSON.parse(await readFile(join(merged, 'coverage.json'))).chinese.corrections, 2);
});

test('correction is exact and rejects dictionary identity/domain drift instead of silently changing another sense', async () => {
  const rules = await loadChineseCorrections();
  const corrected = applyChineseCorrection(aviation, rules);
  assert.equal(corrected.glossZh, '升降舵');
  assert.equal(aviation.glossZh, '电梯');
  assert.deepEqual(applyChineseCorrection(corrected, rules), corrected);
  for (const change of [{ sense: 0 }, { entryId: '9999999' }, { japanese: '別語' }, { reading: 'べつご' },
    { glossEn: 'elevator; lift' }, { fields: [] }, { fields: ['comp'] }]) {
    assert.throws(() => applyChineseCorrection({ ...aviation, ...change }, rules), /identity\/context changed/);
  }
  const unrelated = { ...aviation, key: '9999999:0:0', glossZh: '其他中文' };
  assert.equal(applyChineseCorrection(unrelated, rules), unrelated);
});

test('legacy full-row enrichment only adds dictionary fields and the exact Chinese correction, preserving audio and unknown data', async () => {
  const rules = await loadChineseCorrections();
  const legacy = { ...aviation }; delete legacy.fields;
  const enriched = enrichExistingLexiconRow(legacy, aviation, rules);
  assert.deepEqual(enriched, { ...legacy, fields: ['aviat'], glossZh: '升降舵', chineseSource: 'dictionary-context-correction',
    chineseCorrectionId: 'jmdict-1030630-aviation-elevator-v1' });
  assert.deepEqual(enrichExistingLexiconRow(enriched, aviation, rules), enriched);
  const plain = { ...legacy, key: '9999999:0:0', entryId: '9999999' };
  assert.equal(enrichExistingLexiconRow(plain, { ...plain, fields: [] }, rules), plain);
  assert.throws(() => enrichExistingLexiconRow(legacy, { ...aviation, reading: 'ちがう' }, rules), /identity changed/);
});

test('real eyeglasses uk spelling remains legal only for its actual reading identity, not re_nokanji', () => {
  const spellings = buildSpellingIndex(eyeEntries()['1577670'], 1577670);
  assert.deepEqual(spellings.get('1577670:0:0'), ['めがね', 'メガネ']);
  assert.deepEqual(spellings.get('1577670:1:0'), ['めがね', '眼鏡']);
  assert.equal(spellings.get('1577670:0:0').includes('眼鏡'), false);
  assert(spellings.get('1577670:1:1').includes('眼鏡'));
  assert(spellings.get('1577670:1:2').includes('眼鏡'));
  assert.equal(spellings.size, 6, 'judgment and four-eyes remain distinct sense keys');
});

test('spelling export respects re_restr, stagk, stagr and obsolete/rare/irregular/search-only tags', () => {
  const entry = { k: [['上手', true, []], ['上手い', false, []], ['旧形', false, ['oK']],
    ['稀形', false, ['rK']], ['誤形', false, ['iK']], ['検索形', false, ['sK']]],
    r: [['じょうず', ['上手'], false, true, []], ['うまい', ['上手い'], false, true, []],
      ['カナ', [], true, false, []], ['ふるい', [], false, false, ['ok']], ['まれ', [], false, false, ['rk']]],
    s: [[['上手'], ['じょうず'], ['n'], ['skillfulness'], [], []],
      [['上手い'], ['うまい'], ['n'], ['deliciousness'], [], []],
      [[], ['カナ'], ['n'], ['kana-only item'], [], []],
      [[], [], ['n'], ['general sense'], [], []]],
  };
  const spellings = buildSpellingIndex(entry, 123);
  assert.deepEqual(spellings.get('123:0:0'), ['じょうず', '上手']);
  assert.deepEqual(spellings.get('123:1:1'), ['うまい', '上手い']);
  assert.deepEqual(spellings.get('123:2:2'), ['かな', 'カナ']);
  assert(!spellings.has('123:0:1')); assert(!spellings.has('123:1:0'));
  assert([...spellings.keys()].every(key => !/:3:|:4:/.test(key)));
  assert([...spellings.values()].flat().every(form => !['旧形', '稀形', '誤形', '検索形'].includes(form)));
});

test('spelling metadata rejects malformed/oversize/non-normalized aliases rather than truncating', () => {
  assert.deepEqual(dictionarySpellings(['眼鏡', 'めがね', '眼鏡']), ['めがね', '眼鏡']);
  for (const invalid of [undefined, [], [''], ['Ａ'], ['x'.repeat(161)], ['safe\nunsafe'], Array(129).fill('眼鏡')]) {
    assert.throws(() => dictionarySpellings(invalid), /Invalid JMdict spellings/);
  }
});

test('adding spellings to the previously corrected pack changes no Chinese/domain/audio identity', async () => {
  const rules = await loadChineseCorrections();
  const legacy = applyChineseCorrection(aviation, rules);
  delete legacy.spellings;
  const enriched = enrichExistingLexiconRow(legacy, aviation, rules);
  assert.deepEqual(enriched, { ...legacy, spellings: ['えれべーたー', 'エレベーター'] });
  assert.deepEqual(enrichExistingLexiconRow(enriched, aviation, rules), enriched);
  assert.throws(() => enrichExistingLexiconRow(legacy, { ...aviation, spellings: ['エレベーター'] }, rules), /missing canonical\/reading/);
});

test('enrichment CLI preserves inputs, emits bounded changes and is idempotent without touching audio', async t => {
  const dir = await temp(t), input = join(dir, 'old.jsonl'), reference = join(dir, 'reference.jsonl');
  const legacy = { ...aviation }; delete legacy.fields;
  const plain = { ...legacy, key: '9999999:0:0', entryId: '9999999', sense: 0, audioReady: false, glossZh: '原有中文' };
  const before = [legacy, plain].map(JSON.stringify).join('\n') + '\n';
  await writeFile(input, before);
  await writeFile(reference, [aviation, { ...plain, fields: [] }].map(JSON.stringify).join('\n') + '\n');
  await invoke('enrich-lexicon-metadata.mjs', ['--input', input, '--reference', reference, '--out', join(dir, 'first')]);
  const resultPath = join(dir, 'first', 'lexicon.full.jsonl');
  const result = await lines(resultPath);
  assert.equal(result[0].glossZh, '升降舵'); assert.deepEqual(result[1], plain);
  assert.equal(await readFile(input, 'utf8'), before);
  const delta = await lines(join(dir, 'first', 'metadata-delta.jsonl'));
  assert.equal(delta.length, 1); assert.equal(delta[0].key, aviation.key);
  assert.deepEqual(Object.keys(delta[0].changes).sort(), ['chineseCorrectionId', 'chineseSource', 'fields', 'glossZh']);
  await invoke('enrich-lexicon-metadata.mjs', ['--input', resultPath, '--reference', reference, '--out', join(dir, 'second')]);
  assert.equal(await readFile(join(dir, 'second', 'lexicon.full.jsonl'), 'utf8'), await readFile(resultPath, 'utf8'));
  assert.equal((await lines(join(dir, 'second', 'metadata-delta.jsonl'))).length, 0);
  await assert.rejects(invoke('enrich-lexicon-metadata.mjs', ['--input', resultPath, '--reference', reference, '--out', join(dir, 'first')]), /must not overwrite/);
});

test('enrichment rejects mismatched editions/duplicate keys before creating any output', async t => {
  const dir = await temp(t), input = join(dir, 'old.jsonl'), reference = join(dir, 'reference.jsonl'), out = join(dir, 'out');
  await writeFile(input, JSON.stringify(aviation) + '\n');
  await writeFile(reference, JSON.stringify({ ...aviation, glossEn: 'changed sense' }) + '\n');
  await assert.rejects(invoke('enrich-lexicon-metadata.mjs', ['--input', input, '--reference', reference, '--out', out]), /identity changed/);
  await assert.rejects(readFile(join(out, 'lexicon.full.jsonl')), { code: 'ENOENT' });
  await writeFile(reference, [aviation, aviation].map(JSON.stringify).join('\n'));
  await assert.rejects(invoke('enrich-lexicon-metadata.mjs', ['--input', input, '--reference', reference, '--out', out]), /keys must be unique/);
});

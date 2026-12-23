import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createBundledDictionary } from '../modules/dictionary-assets.js';

const fixtureRow = (key, japanese, reading, glossZh, glossEn, extra = {}) => ({
  key, japanese, reading, glossZh, glossEn, pos: ['n'], posZh: '名词',
  romaji: 'fixture', audio: 'wav/fixture.wav', common: true, ...extra,
});

// Run the unmodified production entry point with isolated files and an actual
// loopback HTTP connection. No extracted/reimplemented resolver or cloud call.
async function startLexicon(t, rows, learnedRows = []) {
  const logs = [];
  const folder = await mkdtemp(join(tmpdir(), 'aiui-resolver-senses-'));
  const data = join(folder, 'lexicon.jsonl');
  const learned = join(folder, 'learned.jsonl');
  await writeFile(data, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  await writeFile(learned, learnedRows.map(row => JSON.stringify(row)).join('\n'));
  const bootstrap = `import {Server} from 'node:http';const listen=Server.prototype.listen;
    Server.prototype.listen=function(...args){this.once('listening',()=>console.log(JSON.stringify({testPort:this.address().port})));
      return listen.apply(this,args);};await import(${JSON.stringify(new URL('../lexicon-service/server.mjs', import.meta.url).href)});`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    env: { LEXICON_HOST: '127.0.0.1', LEXICON_PORT: '0', LEXICON_DATA: data,
      LEXICON_LEARNED: learned, LEXICON_AUDIO: join(folder, 'audio'), LEXICON_NATIVE: join(folder, 'native') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) { const exit = once(child, 'exit'); child.kill('SIGTERM'); await exit; }
    await rm(folder, { recursive: true, force: true });
  });
  const port = await new Promise((resolve, reject) => {
    let pending = '';
    const timer = setTimeout(() => reject(Error('Local lexicon did not start')), 3000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); reject(Error(`Local lexicon exited: ${code}`)); });
    child.stdout.on('data', chunk => {
      pending += chunk;
      for (;;) {
        const end = pending.indexOf('\n'); if (end < 0) break;
        const line = pending.slice(0, end); pending = pending.slice(end + 1);
        let event; try { event = JSON.parse(line); } catch { continue; }
        logs.push(event);
        if (event.testPort) { clearTimeout(timer); resolve(event.testPort); }
      }
    });
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    logs,
    async resolve(items) {
      const response = await fetch(`${base}/v1/resolve`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items }),
        signal: AbortSignal.timeout(3000) });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.results.length, items.length);
      return body.results;
    },
    async lookup(reading) {
      const response = await fetch(`${base}/v1/lexicon?reading=${encodeURIComponent(reading)}`,
        { signal: AbortSignal.timeout(3000) });
      assert.equal(response.status, 200);
      return response.json();
    },
  };
}

const elevatorInput = { id: 'elevator', japanese: 'エレベーター', reading: 'えれべーたー', chinese: '电梯', meaning: 'elevator' };
async function elevatorRows(corrected = false) {
  const candidates = await createBundledDictionary().lookup('エレベーター', 'えれべーたー', 10);
  assert.equal(candidates.find(row => row.key === '1030630:0:1').fields.includes('aviat'), true);
  return candidates.filter(row => ['1030630:0:0', '1030630:0:1'].includes(row.key)).map(row =>
    fixtureRow(row.key, row.japanese, row.reading,
      corrected && row.fields.includes('aviat') ? '（飞机的）升降舵' : '电梯', row.gloss,
      corrected ? { fields: row.fields } : {}));
}

test('legacy elevator translations cannot bypass a collision via same-Chinese synonym or spelling fallback', async t => {
  const api = await startLexicon(t, await elevatorRows());
  const results = await api.resolve([
    elevatorInput,
    { ...elevatorInput, id: 'stronger-English', meaning: 'lift' },
    { ...elevatorInput, id: 'missing-reading', reading: '', meaning: 'lift' },
  ]);
  for (const result of results) {
    assert.equal(result.status, 'ambiguous');
    assert.deepEqual(new Set(result.candidates.map(row => row.key)), new Set(['1030630:0:0', '1030630:0:1']));
    assert.ok(result.candidates.every(row => Array.isArray(row.fields) && row.fields.length === 0));
  }
});

test('identical English, POS and reading do not erase different entries or senses', async t => {
  const api = await startLexicon(t, [
    fixtureRow('2000010:0:0', 'サンプル', 'さんぷる', '样品', 'sample'),
    fixtureRow('2000020:0:0', 'サンプル', 'さんぷる', '样品', 'sample'),
    fixtureRow('2000030:0:0', 'ケース', 'けーす', '盒子', 'case'),
    fixtureRow('2000030:0:1', 'ケース', 'けーす', '盒子', 'case'),
  ]);
  const results = await api.resolve([
    { id: 'entry', japanese: 'サンプル', reading: 'さんぷる', chinese: '样品', meaning: 'sample' },
    { id: 'sense', japanese: 'ケース', reading: 'けーす', chinese: '盒子', meaning: 'case' },
  ]);
  for (const result of results) {
    assert.equal(result.status, 'ambiguous');
    assert.equal(result.candidates.length, 2);
    assert.equal(new Set(result.candidates.map(row => row.key)).size, 2);
  }
});

test('the same entry and sense may collapse kana spelling variants while preserving the preferred legal key', async t => {
  const api = await startLexicon(t, [
    fixtureRow('2000040:0:0', 'あめ', 'あめ', '糖果', 'candy', { fields: ['food'] }),
    fixtureRow('2000040:1:0', 'アメ', 'あめ', '糖果', 'candy', { fields: ['food'] }),
  ]);
  const [result] = await api.resolve([{ id: 'kana', japanese: 'アメ', reading: 'あめ', chinese: '糖果', meaning: 'candy' }]);
  assert.equal(result.status, 'hit');
  assert.equal(result.row.key, '2000040:1:0');
  assert.equal(result.row.japanese, 'アメ');
  assert.deepEqual(result.row.fields, ['food']);
});

test('a unique row still requires compatible meaning, the actual reading and sufficient evidence', async t => {
  const api = await startLexicon(t, [fixtureRow('2000050:0:0', '冷蔵庫', 'れいぞうこ', '冰箱', 'refrigerator')]);
  const correct = { id: 'correct', japanese: '冷蔵庫', reading: 'れいぞうこ', chinese: '冰箱', meaning: 'refrigerator' };
  const results = await api.resolve([
    correct,
    { ...correct, id: 'wrong-object', japanese: 'キーボード', chinese: '键盘', meaning: 'keyboard' },
    { ...correct, id: 'wrong-English', meaning: 'keyboard' },
    { ...correct, id: 'wrong-reading', reading: 'れいぞこ' },
    { ...correct, id: 'missing-reading', reading: '' },
    { id: 'reading-only', reading: correct.reading },
  ]);
  assert.equal(results[0].status, 'hit');
  assert.equal(results[0].row.key, '2000050:0:0');
  for (const result of results.slice(1)) {
    assert.equal(result.status, 'ambiguous', result.id);
    assert.equal(result.candidates[0].key, '2000050:0:0');
  }
});

test('corrected per-sense fields are returned without changing the old row layout or losing a common decisive hit', async t => {
  const api = await startLexicon(t, [
    ...await elevatorRows(true),
    fixtureRow('2000060:0:0', '箸', 'はし', '筷子', 'chopsticks'),
    fixtureRow('2000070:0:0', '橋', 'はし', '桥', 'bridge'),
  ]);
  const [elevator, chopsticks, ambiguousElevator] = await api.resolve([
    elevatorInput,
    { id: 'chopsticks', japanese: '箸', reading: 'はし', chinese: '筷子', meaning: 'chopsticks' },
    { ...elevatorInput, id: 'Chinese-synonym', chinese: '升降机' },
  ]);
  assert.equal(elevator.status, 'hit');
  assert.equal(elevator.row.key, '1030630:0:0');
  assert.deepEqual(elevator.row.fields, []);
  assert.equal(chopsticks.status, 'hit');
  assert.equal(chopsticks.row.key, '2000060:0:0');
  assert.equal(ambiguousElevator.status, 'ambiguous');
  assert.deepEqual(ambiguousElevator.candidates.find(row => row.key === '1030630:0:1').fields, ['aviat']);
  const lookup = await api.lookup(elevatorInput.reading);
  assert.deepEqual(lookup.rows.find(row => row.key === '1030630:0:1').fields, ['aviat']);
});

test('invalid identities and learned confirmation counts do not become dictionary unique hits', async t => {
  const api = await startLexicon(t, [
    fixtureRow('not-a-dictionary-key', 'テスト', 'てすと', '测试', 'test'),
  ], [{ japanese: '架空ソケット', reading: 'かくうそけっと', glossZh: '虚构插座', source: 'ai', confirmations: 3 }]);
  const results = await api.resolve([
    { id: 'invalid-key', japanese: 'テスト', reading: 'てすと', chinese: '测试', meaning: 'test' },
    { id: 'learned', japanese: '架空ソケット', reading: 'かくうそけっと', chinese: '虚构插座' },
  ]);
  assert.ok(results.every(result => result.status !== 'hit'));
});

async function computerPeripheralRows() {
  const dictionary = createBundledDictionary();
  const rows = (await Promise.all([
    dictionary.lookup('モニター', 'もにたー', 16), dictionary.lookup('マウス', 'まうす', 16),
  ])).flat();
  const chinese = {
    '1135430:0:0': '监视器；监控设备（软件或硬件）；监控者',
    '1135430:0:1': '产品或电视节目等的反馈提供者；消费者调查小组成员',
    '1135430:0:2': '（电脑）显示器；显示屏',
    '1127140:0:0': '老鼠（尤指实验用鼠）',
    '1127140:0:1': '（电脑）鼠标',
    '2863111:0:0': '嘴',
  };
  assert.equal(rows.find(row => row.key === '1135430:0:2').gloss, '(computer) monitor; display');
  assert.equal(rows.find(row => row.key === '1127140:0:1').gloss, '(computer) mouse');
  assert.ok(rows.some(row => row.key === '1127140:0:0'));
  assert.ok(rows.some(row => row.key === '2863111:0:0'));
  return rows.map(row => fixtureRow(row.key, row.japanese, row.reading, chinese[row.key], row.gloss,
    { common: row.common, fields: row.fields }));
}

test('parenthesis and whitespace formatting matches the actual computer monitor/mouse senses without promoting animal or mouth', async t => {
  const api = await startLexicon(t, await computerPeripheralRows());
  const monitor = { japanese: 'モニター', reading: 'もにたー', chinese: '显示器', meaning: 'computer monitor' };
  const mouse = { japanese: 'マウス', reading: 'まうす', chinese: '鼠标', meaning: 'computer mouse' };
  const results = await api.resolve([
    { ...monitor, id: 'monitor' },
    { ...mouse, id: 'mouse' },
    { ...monitor, id: 'whitespace', meaning: '  COMPUTER \t  MONITOR  ' },
    { ...mouse, id: 'query-parentheses', meaning: '(computer)   mouse' },
    { ...mouse, id: 'animal', chinese: '老鼠', meaning: 'mouse (esp. a laboratory mouse)' },
    { ...mouse, id: 'mouth', chinese: '嘴', meaning: 'mouth' },
    { ...mouse, id: 'generic', meaning: 'mouse' },
    { ...mouse, id: 'wrong-reading', reading: 'まうず' },
  ]);
  for (const [index, key] of ['1135430:0:2', '1127140:0:1', '1135430:0:2', '1127140:0:1', '1127140:0:0', '2863111:0:0'].entries()) {
    assert.equal(results[index].status, 'hit', results[index].id);
    assert.equal(results[index].row.key, key);
  }
  assert.equal(results[6].status, 'ambiguous', 'A generic mouse does not prove computer rather than animal');
  assert.equal(results[7].status, 'ambiguous', 'Formatting equivalence never bypasses reading identity');
  await new Promise(resolve => setImmediate(resolve));
  const diagnostic = api.logs.find(event => event.event === 'resolve');
  assert.ok(diagnostic);
  assert.equal(diagnostic.details[0].meaningMatch, true);
  assert.equal(diagnostic.details[0].readingMatch, true);
  assert.equal(diagnostic.details[7].readingMatch, false);
  assert.ok(diagnostic.details.every(item => typeof item.meaningMatch === 'boolean' && typeof item.readingMatch === 'boolean'));
  assert.ok(diagnostic.details.every(item => !['r', 'j', 'c', 'm'].some(key => key in item)), 'Safe match diagnostics contain no word content');
});

test('the added full-qualifier comparison keeps negation and comma-delimited explanations intact', async t => {
  const api = await startLexicon(t, [
    fixtureRow('2000080:0:0', '試験用マウス', 'しけんようまうす', '测试对象', 'mouse (not a computer mouse)'),
    fixtureRow('2000090:0:0', '説明用マウス', 'せつめいようまうす', '说明对象', 'mouse (not a computer mouse, nor a trackpad)'),
    fixtureRow('2000100:0:0', '対照用マウス', 'たいしょうようまうす', '对照对象', '(not a computer) mouse'),
  ]);
  const results = await api.resolve([
    { id: 'negated-tail', japanese: '試験用マウス', reading: 'しけんようまうす', chinese: '测试对象', meaning: 'computer mouse' },
    { id: 'negated-prefix', japanese: '対照用マウス', reading: 'たいしょうようまうす', chinese: '对照对象', meaning: 'computer mouse' },
    { id: 'truncated-qualifier', japanese: '説明用マウス', reading: 'せつめいようまうす', chinese: '说明对象', meaning: 'mouse not a computer mouse' },
    { id: 'complete-qualifier', japanese: '説明用マウス', reading: 'せつめいようまうす', chinese: '说明对象', meaning: 'mouse not a computer mouse, nor a trackpad' },
  ]);
  assert.ok(results.slice(0, 3).every(result => result.status === 'ambiguous'));
  assert.equal(results[3].status, 'hit');
  assert.equal(results[3].row.key, '2000090:0:0');
});

test('formatting support retains legacy unqualified matching without inventing prefix or synonym matches', async t => {
  const api = await startLexicon(t, [
    fixtureRow('2000110:0:0', '林檎', 'りんご', '苹果', 'apple (fruit)'),
    fixtureRow('1040910:0:0', 'キーボード', 'きーぼーど', '键盘', 'keyboard'),
    fixtureRow('1079090:0:0', 'ティッシュ', 'てぃっしゅ', '纸巾；面巾纸', 'tissue; facial tissue'),
  ]);
  const results = await api.resolve([
    { id: 'legacy-unqualified', japanese: '林檎', reading: 'りんご', chinese: '苹果', meaning: 'apple' },
    { id: 'unlisted-prefix', japanese: 'キーボード', reading: 'きーぼーど', chinese: '键盘', meaning: 'computer keyboard' },
    { id: 'unlisted-synonym', japanese: 'ティッシュ', reading: 'てぃっしゅ', chinese: '纸巾', meaning: 'tissue paper' },
  ]);
  assert.equal(results[0].status, 'hit');
  assert.equal(results[1].status, 'ambiguous');
  assert.equal(results[2].status, 'ambiguous');
});

async function eyeglassRows(withSpellings = true) {
  const dictionary = createBundledDictionary();
  const rows = (await dictionary.lookup('めがね', 'めがね', 16)).filter(row => row.entryId === '1577670');
  const literal = await dictionary.lookup('眼鏡', 'めがね', 16);
  assert.ok(literal.some(row => row.key === '1577670:1:0'));
  assert.ok(!literal.some(row => row.key === '1577670:0:0'), 'The katakana reading is explicitly re_nokanji');
  const chinese = ['眼镜', '判断力；辨别力；洞察力', '戴眼镜的人'];
  return rows.map(row => fixtureRow(row.key, row.japanese, row.reading, chinese[row.sense], row.gloss,
    withSpellings ? { spellings: row.key.split(':')[1] === '0' ? ['めがね', 'メガネ'] : ['めがね', '眼鏡'] } : {}));
}

test('row-specific JMdict spellings retain the legal eyeglasses reading identity through deduplication', async t => {
  const api = await startLexicon(t, await eyeglassRows());
  const [result, conflicting] = await api.resolve([
    { id: 'eyeglasses', japanese: '眼鏡', reading: 'めがね', chinese: '眼镜', meaning: 'eyeglasses' },
    { id: 'invented-spelling', japanese: '架空の別物', reading: 'めがね', chinese: '眼镜', meaning: 'eyeglasses' },
  ]);
  assert.equal(result.status, 'hit');
  assert.equal(result.row.key, '1577670:1:0', 'Never attach the kanji alias to the re_nokanji row 0:0');
  assert.equal(result.row.japanese, 'めがね', 'Recognition spelling does not rewrite the canonical response');
  assert.equal(result.row.glossEn, 'glasses; eyeglasses; spectacles');
  assert.equal(conflicting.status, 'ambiguous', 'English and Chinese agreement cannot invent a legal Japanese spelling');
});

test('legal spellings work across objects and preserve competing noun meanings without a word whitelist', async t => {
  const api = await startLexicon(t, [
    fixtureRow('1573820:0:0', 'はさみ', 'はさみ', '剪刀；修枝剪；修甲剪', 'scissors; shears; clippers', { spellings: ['はさみ', '鋏', '剪刀'] }),
    fixtureRow('1573820:0:1', 'はさみ', 'はさみ', '打孔器', 'hole punch', { spellings: ['はさみ', '鋏', '剪刀'] }),
    fixtureRow('1555480:0:0', 'りんご', 'りんご', '苹果（水果）', 'apple (fruit)', { spellings: ['りんご', '林檎'] }),
    fixtureRow('1555480:0:1', 'りんご', 'りんご', '苹果树（学名：Malus pumila）', 'apple tree (Malus pumila)', { spellings: ['りんご', '林檎'] }),
    fixtureRow('1566500:0:0', 'ほうき', 'ほうき', '扫帚', 'broom', { spellings: ['ほうき', '箒', 'ほうき'] }),
  ]);
  const results = await api.resolve([
    { id: 'scissors', japanese: '鋏', reading: 'はさみ', chinese: '剪刀', meaning: 'scissors' },
    { id: 'apple', japanese: '林檎', reading: 'りんご', chinese: '苹果', meaning: 'apple' },
    { id: 'broom', japanese: '箒', reading: 'ほうき', chinese: '扫帚', meaning: 'broom' },
    { id: 'alias-index-only', japanese: '箒', reading: 'ほき', chinese: '', meaning: 'broom' },
  ]);
  for (const [index, key] of ['1573820:0:0', '1555480:0:0', '1566500:0:0'].entries()) {
    assert.equal(results[index].status, 'hit');
    assert.equal(results[index].row.key, key);
  }
  assert.equal(results[3].status, 'ambiguous', 'The alias word index can find a candidate, but cannot fix a conflicting reading');
  assert.equal(results[3].candidates[0].key, '1566500:0:0');
});

test('spelling evidence stays attached to its own sense and reading instead of being pooled across an entry', async t => {
  const api = await startLexicon(t, [
    fixtureRow('2000120:0:0', 'はこ', 'はこ', '盒子', 'box', { spellings: ['はこ', '箱'] }),
    fixtureRow('2000120:0:1', 'はこ', 'はこ', '胸部', 'chest', { spellings: ['はこ', '函'] }),
    fixtureRow('2000120:1:0', 'かん', 'かん', '盒子', 'box', { spellings: ['かん', '函'] }),
  ]);
  const results = await api.resolve([
    { id: 'wrong-sense-spelling', japanese: '箱', reading: 'はこ', chinese: '胸部', meaning: 'chest' },
    { id: 'right-sense-spelling', japanese: '函', reading: 'はこ', chinese: '胸部', meaning: 'chest' },
    { id: 'wrong-reading-spelling', japanese: '函', reading: 'はこ', chinese: '盒子', meaning: 'box' },
    { id: 'right-reading-spelling', japanese: '函', reading: 'かん', chinese: '盒子', meaning: 'box' },
  ]);
  assert.equal(results[0].status, 'ambiguous');
  assert.equal(results[1].row?.key, '2000120:0:1');
  assert.equal(results[2].status, 'ambiguous');
  assert.equal(results[3].row?.key, '2000120:1:0');
});

test('legacy rows without spellings remain conservative and do not learn aliases from sibling rows', async t => {
  const api = await startLexicon(t, await eyeglassRows(false));
  const [result] = await api.resolve([{ id: 'legacy', japanese: '眼鏡', reading: 'めがね', chinese: '眼镜', meaning: 'eyeglasses' }]);
  assert.equal(result.status, 'ambiguous');
});

test('invalid or unbounded spelling metadata fails startup rather than partially loading aliases', async t => {
  for (const spellings of [null, '別写', [], [''], ['a\nb'], ['a'.repeat(161)], Array(129).fill('別写')]) {
    await assert.rejects(startLexicon(t, [fixtureRow('2000130:0:0', 'てすと', 'てすと', '测试', 'test', { spellings })]),
      /Local lexicon exited/);
  }
});

test('intersecting legal spellings remove real canonical duplicates without transferring one row\'s forms to another key', async t => {
  const api = await startLexicon(t, [
    ...await eyeglassRows(),
    fixtureRow('1586040:0:0', '合鴨', 'あいがも', '绿头鸭与家鸭的杂交种', 'cross between a mallard and domestic duck', { spellings: ['あいがも', '合鴨'] }),
    fixtureRow('1586040:1:0', 'アイガモ', 'あいがも', '绿头鸭与家鸭的杂交种', 'cross between a mallard and domestic duck', { spellings: ['あいがも', 'アイガモ'] }),
  ]);
  const duck = { reading: 'あいがも', chinese: '绿头鸭与家鸭的杂交种', meaning: 'cross between a mallard and domestic duck' };
  const results = await api.resolve([
    { ...duck, id: 'shared-reading', japanese: 'あいがも' },
    { ...duck, id: 'katakana-only-row', japanese: 'アイガモ' },
    { ...duck, id: 'kanji-only-row', japanese: '合鴨' },
    { id: 'judgment-same-sense', japanese: 'めがね', reading: 'めがね', chinese: '判断力', meaning: 'judgment' },
  ]);
  assert.ok(results.every(result => result.status === 'hit'));
  assert.equal(results[1].row.key, '1586040:1:0');
  assert.equal(results[1].row.japanese, 'アイガモ');
  assert.equal(results[2].row.key, '1586040:0:0');
  assert.equal(results[3].row.key, '1577670:1:1', 'Equivalent abstract variants merge only within sense 1, never with eyeglasses sense 0');
});

test('spelling-based deduplication cannot cross identities or disjoint spellings, and missing metadata retains old rules', async t => {
  const api = await startLexicon(t, [
    fixtureRow('2000140:0:0', '別甲', 'べつ', '示例', 'sample', { spellings: ['べつ', '別甲'] }),
    fixtureRow('2000150:0:0', '別乙', 'べつ', '示例', 'sample', { spellings: ['べつ', '別乙'] }),
    fixtureRow('2000160:0:0', '義甲', 'ぎ', '示例', 'sample', { spellings: ['ぎ', '義甲'] }),
    fixtureRow('2000160:0:1', '義乙', 'ぎ', '示例', 'sample', { spellings: ['ぎ', '義乙'] }),
    fixtureRow('2000170:0:0', '甲', 'きのう', '示例', 'sample', { spellings: ['甲'] }),
    fixtureRow('2000170:1:0', '乙', 'きのう', '示例', 'sample', { spellings: ['乙'] }),
    fixtureRow('2000180:0:0', 'かな', 'かな', '示例', 'sample', { spellings: ['かな', '仮名'] }),
    fixtureRow('2000180:1:0', '仮名', 'かな', '示例', 'sample'),
  ]);
  const results = await api.resolve(['べつ', 'ぎ', 'きのう', 'かな'].map((reading, i) =>
    ({ id: String(i), reading, japanese: '', chinese: '示例', meaning: 'sample' })));
  for (const result of results) {
    assert.equal(result.status, 'ambiguous');
    assert.equal(result.candidates.length, 2);
  }
});

test('a matching legal row survives deduplication even when an unmatched short common kanji would win a weighted preference', async t => {
  const longCanonical = 'とてもながいひらがなのひょうき'.repeat(3);
  const api = await startLexicon(t, [
    fixtureRow('2000190:0:0', longCanonical, 'こゆう', '测试对象', 'test object',
      { common: false, spellings: ['こゆう', '長い正式表記', longCanonical] }),
    fixtureRow('2000190:1:0', '甲', 'こゆう', '测试对象', 'test object', { spellings: ['こゆう', '甲'] }),
  ]);
  const [result] = await api.resolve([{ id: 'long-legal', japanese: '長い正式表記', reading: 'こゆう', chinese: '测试对象', meaning: 'test object' }]);
  assert.equal(result.status, 'hit');
  assert.equal(result.row.key, '2000190:0:0');
  assert.equal(result.row.japanese, longCanonical);
});

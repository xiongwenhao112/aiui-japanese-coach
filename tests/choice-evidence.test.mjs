import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPage } from '../modules/page.js';
import { chooseCard, validLexiconRow } from '../modules/lexicon-resolve.js';
import { pronunciationKey } from '../modules/preparation.js';

const lift = { key: '1030630:0:0', japanese: 'エレベーター', reading: 'えれべーたー',
  glossZh: '电梯', glossEn: 'elevator; lift', pos: ['n'], posZh: '名词', fields: [], audio: 'test.wav' };
const control = { ...lift, key: '1030630:0:1', glossZh: '升降舵', glossEn: 'elevator', fields: ['aviat'] };

async function mount(t, candidates) {
  const ready = new Set();
  let at = 1000;
  const page = createPage({ cancel() {}, clearPhoto() {}, dispose() {}, capture: async () => new Blob(['fixture']),
    prepareScene: async () => [chooseCard({ id: 'object-0', chinese: '电梯', x: 0 }, candidates, 'fixture-edition')],
    prepareAudio: async card => ready.add(pronunciationKey(card)),
    isAudioReady: card => ready.has(pronunciationKey(card)), canPrepareLocally: () => false,
  }, undefined, () => at);
  page.setData = patch => Object.assign(page.data, patch);
  page.onLoad(); t.after(() => page.onUnload());
  await page.capture();
  assert.equal(page.data.screen, 'choose');
  return { page, key(code) { at += 250; page.onKeyUp({ code, preventDefault() {} }); } };
}

test('different elevator senses retain full English and show the aviation field before selection', async t => {
  const { page, key } = await mount(t, [lift, control]);
  assert.equal(page.data.chooseEnglish, 'elevator; lift');
  assert.equal(page.data.chooseLines.english.map(line => line.text).join(''), lift.glossEn);
  assert.equal(page.data.chooseCurrent.glossZh, '电梯');
  key('ArrowRight');
  assert.equal(page.data.chooseCurrent.glossZh, '升降舵');
  assert.equal(page.data.chooseFieldHint, '领域：航空');
  assert.equal(page.data.chooseEnglish, 'elevator');
  await page.confirmChoice();
  assert.equal(page.data.screen, 'cards');
  assert.equal(page.data.current.dictionaryCandidate, control.key);
  assert.deepEqual(page.data.current.dictionaryFields, ['aviat']);
  assert.equal(page.data.current.chinese, '升降舵');
  assert.equal(page.data.current.reading, control.reading);
});

test('legacy same-Chinese candidates still expose later English synonyms without a cutoff', async t => {
  const { page, key } = await mount(t, [lift, { ...control, glossZh: '电梯', fields: undefined }]);
  assert.equal(page.data.chooseEnglish, 'elevator; lift');
  key('ArrowRight');
  assert.equal(page.data.chooseEnglish, 'elevator');
  assert.equal(page.data.chooseFieldHint, '');
});

test('long candidate evidence scrolls completely without switching candidates and resets on navigation', async t => {
  const longGloss = 'elevator; ' + 'complete sense evidence; '.repeat(24) + 'DISTINCT FINAL MEANING';
  const { page, key } = await mount(t, [{ ...lift, glossEn: longGloss }, control]);
  assert.equal(page.data.chooseLines.english.map(line => line.text).join(''), longGloss);
  assert.equal(page.data.chooseExtended, true);
  assert.equal(page.data.chooseViewportHeight, 160);
  for (let index = 0; index < 30; index++) key('ArrowDown');
  assert.equal(page.data.chooseIndex, 0);
  assert.equal(page.data.chooseScroll, page.data.chooseBodyHeight - page.data.chooseViewportHeight);
  key('ArrowUp');
  assert(page.data.chooseScroll < page.data.chooseBodyHeight - page.data.chooseViewportHeight);
  key('ArrowRight');
  assert.equal(page.data.chooseIndex, 1);
  assert.equal(page.data.chooseScroll, 0);
  key('ArrowLeft');
  assert.equal(page.data.chooseIndex, 0);
  assert.equal(page.data.chooseScroll, 0);
  page.onHide();
  assert.equal(page.data.screen, 'capture');
  assert.equal(page.data.chooseCandidates.length, 0);
  assert.equal(page.data.chooseExtended, false);
});

test('optional dictionary fields preserve old responses and reject malformed metadata', () => {
  assert.equal(validLexiconRow(lift), true);
  assert.equal(validLexiconRow(control), true);
  assert.equal(validLexiconRow({ ...lift, fields: undefined }), true);
  assert.equal(validLexiconRow({ ...lift, fields: ['unknown-field'] }), true);
  assert.equal(validLexiconRow({ ...lift, fields: ['Buddh'] }), true, 'official JMdict domain tags retain case');
  for (const fields of [null, 'aviat', [3], ['aviat\n'], ['<script>'], Array(33).fill('aviat')]) {
    assert.equal(validLexiconRow({ ...lift, fields }), false);
  }
});

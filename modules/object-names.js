// Explicit common names only. Never infer an unknown object's identity from
// an unrelated Chinese label or strip arbitrary Japanese noun modifiers.
const aliases = {
  杯子: 'コップ', 水杯: 'コップ', 牙刷: '歯ブラシ', 纸巾: 'ティッシュ', 紙巾: 'ティッシュ',
  面巾纸: 'ティッシュ', 抽纸: 'ティッシュ', 易拉罐: '缶', 饮料罐: '缶', 金属罐: '缶',
  飲料缶: '缶', プルタブ缶: '缶',
  键盘: 'キーボード', 电脑键盘: 'キーボード', 计算机键盘: 'キーボード', コンピューターキーボード: 'キーボード',
};
const commonNouns = new Set(['コップ', 'カップ', 'マグカップ', '歯ブラシ', '歯ぶらし', 'ハブラシ',
  'ティッシュ', 'ティッシュペーパー', '缶', 'アルミ缶']);
const modifier = /^(?:白い|黒い|赤い|青い|黄色い|透明な|大きい|小さい|プラスチック製の|プラスチックの|ガラス製の|ガラスの|陶器製の|陶器の|ステンレス製の|ステンレスの)/;

export function normalizeObjectCard(card) {
  const raw = typeof card.japanese === 'string' ? card.japanese : '';
  let japanese = raw.normalize('NFKC').trim();
  if (!japanese && Object.prototype.hasOwnProperty.call(aliases, card.chinese)) japanese = aliases[card.chinese];
  let base = japanese;
  for (let count = 0; count < 4 && modifier.test(base); count++) base = base.replace(modifier, '');
  if (commonNouns.has(base)) japanese = base;
  if (Object.prototype.hasOwnProperty.call(aliases, japanese)) japanese = aliases[japanese];
  return japanese === raw ? card : { ...card, japanese, recognitionJapanese: raw };
}

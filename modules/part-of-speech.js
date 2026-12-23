const LABELS = {
  n: '名词', 'n-adv': '副词性名词', 'n-pr': '专有名词', 'n-pref': '名词前缀', 'n-suf': '名词后缀',
  'n-t': '时间名词', num: '数词', ctr: '量词', pn: '代词', exp: '表达', int: '感叹词',
  'adj-i': 'い形容词', 'adj-ix': 'い形容词', 'adj-na': 'な形容词', 'adj-no': 'の形容词',
  'adj-f': '连体词', 'adj-pn': '连体词', 'adj-t': 'タルト形容词', 'adj-kari': '古语形容词',
  'adj-ku': '古语形容词', 'adj-shiku': '古语形容词', 'adj-nari': '古语形容词',
  adv: '副词', 'adv-to': '副词', aux: '助动词', 'aux-v': '助动词', 'aux-adj': '助形容词',
  conj: '接续词', cop: '判断助动词', pref: '前缀', suf: '后缀', prt: '助词', unc: '未分类',
  vs: 'サ变动词', 'vs-i': 'サ变动词', 'vs-s': 'サ变动词', 'vs-c': '古语サ变动词',
  vi: '自动词', vt: '他动词', vk: 'カ变动词', vz: 'ザ变动词', vn: '古语动词', vr: '古语动词',
};
export function partOfSpeech(tags) {
  const labels = (Array.isArray(tags) ? tags : []).map((tag) => LABELS[tag] ||
    (/^v1(?:-|$)/.test(tag) ? '一段动词' : /^v5/.test(tag) ? '五段动词' : /^v[24]/.test(tag) ? '古语动词' : ''));
  return [...new Set(labels.filter(Boolean))].join(' / ') || '待核对';
}

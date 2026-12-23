import { toHiragana, rhythmNote } from './pronunciation.js';
export { toHiragana } from './pronunciation.js';

// Curated vocabulary corrects common model reading errors. Other visible objects
// are accepted after validation; this is not a hard-coded recognition result.
const entries = [
  ['book', '本', 'ほん', 'hon', '书', 'これは本です。', '这是一本书。', '书本,图书'],
  ['cup', 'コップ', 'コップ', 'koppu', '杯子', 'コップに水があります。', '杯子里有水。', '水杯,玻璃杯'],
  ['chair', '椅子', 'いす', 'isu', '椅子', '椅子に座ります。', '坐在椅子上。', '座椅'],
  ['desk', '机', 'つくえ', 'tsukue', '书桌', '机の上に本があります。', '桌上有一本书。', '桌子,办公桌'],
  ['phone', 'スマートフォン', 'スマートフォン', 'sumātofon', '手机', 'これは私のスマートフォンです。', '这是我的手机。', '智能手机'],
  ['computer', 'パソコン', 'パソコン', 'pasokon', '电脑', 'パソコンを使います。', '使用电脑。', '计算机'],
  ['pen', 'ペン', 'ペン', 'pen', '笔', 'ペンで名前を書きます。', '用笔写名字。', '钢笔,圆珠笔,签字笔'],
  ['notebook', 'ノート', 'ノート', 'nōto', '纸质笔记本', 'ノートに書きます。', '写在笔记本上。', '笔记本,本子,记事本'],
  ['bag', 'かばん', 'かばん', 'kaban', '包', 'かばんを持っています。', '拿着包。', '书包,背包,手提包'],
  ['bottle', 'ボトル', 'ボトル', 'botoru', '瓶子', 'ボトルに水を入れます。', '往瓶子里装水。', '水瓶,饮料瓶'],
  ['clock', '時計', 'とけい', 'tokei', '钟表', '時計を見ます。', '看钟表。', '时钟,挂钟,手表'],
  ['window', '窓', 'まど', 'mado', '窗户', '窓を開けます。', '打开窗户。', '窗'],
  ['door', 'ドア', 'ドア', 'doa', '门', 'ドアを開けます。', '打开门。', '房门'],
  ['umbrella', '傘', 'かさ', 'kasa', '伞', '傘を持っていきます。', '带上伞。', '雨伞'],
  ['flower', '花', 'はな', 'hana', '花', 'きれいな花ですね。', '真是漂亮的花。', '鲜花'],
  ['plant', '観葉植物', 'かんようしょくぶつ', "kan'yō shokubutsu", '观叶植物', '観葉植物に水をあげます。', '给观叶植物浇水。', '观赏绿植'],
  ['glasses', '眼鏡', 'めがね', 'megane', '眼镜', '眼鏡をかけます。', '戴眼镜。', 'メガネ'],
  ['keys', '鍵', 'かぎ', 'kagi', '钥匙', '鍵を探しています。', '正在找钥匙。', '钥匙串'],
  ['plate', '皿', 'さら', 'sara', '盘子', '皿を洗います。', '洗盘子。', '碟子,餐盘'],
  ['apple', 'りんご', 'りんご', 'ringo', '苹果', 'りんごを食べます。', '吃苹果。', ''],
  ['monitor', 'モニター', 'もにたー', 'monitā', '显示器', 'モニターを見ます。', '看显示器。', '电脑显示器,显示屏,电脑屏幕,显示器/屏幕,显示器／屏幕,ディスプレイ,ディスプレー,モニタ'],
  ['screen', '画面', 'がめん', 'gamen', '屏幕', '画面が明るいです。', '屏幕很亮。', '屏幕画面,显示画面'],
  ['wall', '壁', 'かべ', 'kabe', '墙壁', '壁は白いです。', '墙壁是白色的。', '墙,墙面,内墙'],
  ['mug', 'マグカップ', 'まぐかっぷ', 'magukappu', '马克杯', 'マグカップで飲みます。', '用马克杯喝东西。', '带柄杯,马口杯'],
  ['laptop', 'ノートパソコン', 'のーとぱそこん', 'nōto pasokon', '笔记本电脑', 'ノートパソコンを使います。', '使用笔记本电脑。', '便携电脑,ラップトップ'],
  ['potted-plant', '鉢植え', 'はちうえ', 'hachiue', '盆栽植物', '鉢植えに水をあげます。', '给盆栽植物浇水。', '盆栽,盆栽花卉'],
  ['drinking-cup', 'カップ', 'かっぷ', 'kappu', '杯子', 'カップに水を入れます。', '往杯子里倒水。', '茶杯'],
  ['toothbrush', '歯ブラシ', 'はぶらし', 'haburashi', '牙刷', '歯ブラシを使います。', '使用牙刷。', '歯ぶらし,ハブラシ'],
  ['tissue', 'ティッシュ', 'てぃっしゅ', 'tisshu', '纸巾', 'ティッシュを使います。', '使用纸巾。', '面巾纸,抽纸,紙巾'],
  ['tissue-paper', 'ティッシュペーパー', 'てぃっしゅぺーぱー', 'tisshu pēpā', '纸巾', 'ティッシュペーパーを使います。', '使用纸巾。', ''],
  ['can', '缶', 'かん', 'kan', '罐子', '缶を持っています。', '拿着罐子。', '易拉罐,饮料罐,金属罐,飲料缶,プルタブ缶'],
  ['aluminum-can', 'アルミ缶', 'あるみかん', 'arumi kan', '铝罐', 'アルミ缶を集めます。', '收集铝罐。', '铝制罐子'],
  ['keyboard', 'キーボード', 'きーぼーど', 'kībōdo', '键盘', 'キーボードを使います。', '使用键盘。', '电脑键盘,计算机键盘,コンピューターキーボード'],
];

// Mandarin approximations follow the Japanese reading, not the Chinese meaning.
// They cannot encode Japanese vowels, pitch, mora timing or the r flap exactly.
// Timing and articulation notes must never become spoken hint text.
const approximateReadings = {
  book: '厚恩', cup: '阔普', chair: '伊苏', desk: '粗库诶',
  phone: '苏玛托佛恩', computer: '帕索空', pen: '佩恩',
  notebook: '诺托', bag: '卡班', bottle: '波托鲁', clock: '托克伊',
  window: '玛多', door: '多阿', umbrella: '卡萨', flower: '哈娜',
  plant: '康哟肖库布粗', glasses: '咩嘎内', keys: '卡吉', plate: '萨拉', apple: '林果',
  monitor: '莫尼塔', screen: '嘎咩恩', wall: '卡呗',
  mug: '玛古卡普', laptop: '诺托帕索空', 'potted-plant': '哈七乌诶',
  'drinking-cup': '卡普', toothbrush: '哈布拉西', tissue: '提休',
  'tissue-paper': '提休佩帕', can: '康', 'aluminum-can': '阿鲁米康',
  keyboard: '基波多',
};

const pronunciationNotes = {
  book: '厚恩连读；ん鼻音收尾，不添元音',
  cup: 'こ后停一拍，再读ぷ', chair: 'す的u很轻，不读汉语si',
  desk: 'つ≈tsu；く≈ku；え单独一拍',
  phone: 'まー长音两拍；ふぉ≈fo', computer: 'ん鼻音收尾，不读成ng',
  pen: 'ぺ≈pe；ん鼻音收尾，不添元音', notebook: 'のー长音两拍',
  bag: 'ん鼻音收尾，不读成汉语班', bottle: 'る轻弹舌，不卷舌',
  clock: 'けい常读长e，不读汉语克', window: 'まど两拍，不套汉语声调',
  door: 'ど・あ两拍，あ要单独发音', umbrella: 'か・さ两拍，不套汉语声调',
  flower: 'は・な两拍，不套汉语声调', plant: 'ん占一拍；よう长音；つ≈tsu',
  glasses: 'め・ね的e不滑向i', keys: 'ぎ≈gi，不读成汉语ji',
  plate: 'ら轻弹舌，不卷舌', apple: 'り轻弹舌；ご≈go，不加u介音',
  monitor: 'たー长音两拍，其余各一拍', screen: 'め≈me；ん鼻音收尾，不添元音',
  wall: 'べ≈be，e不滑向i', mug: 'か后停一拍，再读ぷ',
  laptop: 'のー长音两拍；ん鼻音收尾', 'potted-plant': 'は・ち・う・え四拍',
  'drinking-cup': 'か后停一拍，再读ぷ', toothbrush: 'ら轻弹舌；し接近shi',
  tissue: 'てぃ≈ti；っ后停一拍；しゅ≈shu',
  'tissue-paper': 'っ后停一拍；ぺー、ぱー为长音', can: 'ん鼻音收尾，不添元音',
  'aluminum-can': 'る轻弹舌；ん鼻音收尾',
  keyboard: 'きー、ぼー各两拍；ど一拍，不套汉语声调',
};

export const WORDS = entries.map(([id, japanese, reading, romaji, chinese, example, translation, aliases]) => ({
  id, japanese, reading: toHiragana(reading), romaji, chinese, example, translation,
  chinesePronunciation: approximateReadings[id],
  pronunciationNote: pronunciationNotes[id] || rhythmNote(toHiragana(reading)),
  aliases: aliases ? aliases.split(',') : [],
}));

export function findWord(item) {
  // Object identity wins over a model's possibly wrong reading. Do not turn an
  // unrelated object into a reviewed word simply because they are homophones.
  return WORDS.find((word) => word.japanese === item.japanese || word.aliases.includes(item.japanese)) ||
    WORDS.find((word) => word.chinese === item.chinese || word.aliases.includes(item.chinese)) ||
    (!item.japanese && !item.chinese
      ? WORDS.find((word) => word.reading === toHiragana(item.reading)) : undefined);
}

export function canSpeakCard(card) {
  return !card?.dictionaryStatus || ['matched', 'ai'].includes(card.dictionaryStatus);
}

export function buildLessonText(card) {
  if (!canSpeakCard(card)) throw new Error('该词读音尚未核对，请重新拍照。');
  const known = card.dictionaryStatus ? null : findWord(card);
  const reading = toHiragana(known?.reading || card.reading);
  if (!reading || !/^[\u3041-\u3096\sー・]+$/.test(reading)) throw new Error('词卡读音不完整，请重新拍照。');
  return reading;
}


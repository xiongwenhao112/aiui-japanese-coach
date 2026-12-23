// Preview-only state fixtures; never shipped in the app or passed to speech.
import { WORDS } from '../modules/words.js';
import { kanaRomaji } from '../modules/pronunciation.js';
const cards = WORDS.slice(0, 10).map((word, i) => ({ ...word, dictionaryStatus: 'matched', partOfSpeech: '名词', loadState: 'ready', x: i / 10 }));
const extended = { ...cards[9], japanese: '仮'.repeat(24), chinese: '中'.repeat(40),
  reading: 'ち'.repeat(40), romaji: kanaRomaji('ち'.repeat(40)), chinesePronunciation: '齐'.repeat(40),
  pronunciationNote: '仅作排版测试，不是学习内容' };
const pending = { ...cards[9], japanese: '名称待核对', chinese: '待确认物品', reading: '待核对', romaji: '暂缺',
  chinesePronunciation: '暂缺', pronunciationNote: '联网核对超时，点选可重试，无需重拍', dictionaryStatus: 'uncertain', loadState: 'failed', loadError: '词条加载未完成，轻触重试' };
export const layoutCases = [
  { name: 'capture', screen: 'capture' },
  { name: 'capturing', screen: 'capture', capturePhase: 'capturing' },
  { name: 'recognizing', screen: 'capture', capturePhase: 'recognizing' },
  { name: 'verifying', screen: 'capture', capturePhase: 'verifying', cards: cards.slice(0, 8).map((card, i) => ({ ...card, loadState: i < 4 ? 'ready' : 'pending' })) },
  { name: 'repairing', screen: 'capture', capturePhase: 'preparing', cards: cards.slice(0, 8).map((card, i) => ({ ...card, loadState: i < 7 ? 'ready' : 'failed' })) },
  { name: 'permission-error', screen: 'capture', notice: '相机未获授权，请在设备设置中允许相机权限后重试。', noticeError: true },
  { name: 'empty', screen: 'capture', notice: '没有找到清晰的主要物体。请靠近物品，重新拍一张。' },
  { name: 'first-card', screen: 'cards', cards },
  { name: 'tenth-card', screen: 'cards', cards, index: 9 },
  { name: 'long-fields', screen: 'cards', index: 9, cards: [...cards.slice(0, 9), { ...cards[9],
    // Deliberately long strings, not a vocabulary lesson. Derived romaji can
    // exceed the model's 60-character input bound.
    japanese: 'ポータブルワイヤレスノイズキャンセリングヘッド',
    chinese: '用于验证排版边界的超长中文物品名称示例',
    reading: 'ぽーたぶるわいやれすのいずきゃんせりんぐへっどふぉんあいうえおかき',
    romaji: 'pōtaburuwaiyaresunoizukyanseringuheddofonabcdefghijklmnopqrstuvwxyz',
    chinesePronunciation: '坡塔布鲁瓦伊亚雷苏诺伊兹恰恩塞林古黑多佛恩阿伊乌诶哦卡基库克阔',
    pronunciationNote: '长音两拍；促音停一拍；中文谐音只用于辅助记忆',
  }] },
  { name: 'extended-word', screen: 'cards', cards: [...cards.slice(0, 9), extended], index: 9 },
  { name: 'retry-error', screen: 'cards', index: 9, cards: [...cards.slice(0, 9), pending], noticeError: true,
    notice: '语音网络请求失败，请检查眼镜和手机的网络连接后重试。若仍无法完成，可重新打开助手再试。' },
  { name: 'retrying', screen: 'cards', audioPhase: 'preparing', index: 9, cards: [...cards.slice(0, 9), pending], notice: '正在用原照片重新核对，无需重拍…' },
  { name: 'ai-card', screen: 'cards', cards: [{ ...cards[0], japanese: 'コーヒー', reading: 'こーひー', chinese: '咖啡',
    romaji: 'kōhī', chinesePronunciation: '阔黑', dictionaryStatus: 'ai', pronunciationNote: 'AI补充，词义与读音仅供参考' }] },
  { name: 'playing', screen: 'cards', audioPhase: 'playing', cards, notice: '正在播放「ほん」…' },
  { name: 'preparing-audio', screen: 'cards', audioPhase: 'preparing', cards, notice: '正在准备发音，可左右切换其他词。' },
  { name: 'partial-failure', screen: 'cards', index: 8,
    cards: [...cards.slice(0, 9), { ...pending, dictionaryStatus: 'pending', pronunciationNote: '正在核对，可以先学习其他词卡' }] },
  { name: 'sources', screen: 'sources' },
];

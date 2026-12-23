import { writeFile } from 'node:fs/promises';
import { WORDS } from '../modules/words.js';

const rows = WORDS.map((word) => `| ${[word.chinese, word.japanese, word.reading, word.romaji,
  word.chinesePronunciation, word.pronunciationNote].join(' | ')} |`);
const report = `# 常见词教学提示 · 0.2.0

本表从 modules/words.js 生成，是${WORDS.length}条常见词的中文教学提示；完整JMdict词典另见docs/dictionary.md。
用 node tools/vocabulary-report.mjs 更新。中文谐音是本项目编写的普通话记忆提示，不是词典音标或经日语教师认证的发音材料。

中文含义先对应到日语物品名称，再以该词的假名读音核对罗马字和中文谐音。不能把日语汉字按中文读音念出来，也不能用中文释义替代谐音。
同一段日语音频用于平假名和罗马音；中文谐音用中文播报，发音说明只显示。汉字近似音无法复现日语元音、轻弹舌、长短音、促音和鼻音，不应拿谐音播报代替日语音频。

| 中文 | 日语 | 平假名读音 | 罗马字 | 谐音参考 | 发音说明（不播报） |
| --- | --- | --- | --- | --- | --- |
${rows.join('\n')}

## 数据与规则的边界

- 外来词正常写法仍保留片假名，平假名栏仅展示读音，长音符号ー保留。
- 谐音刻意不包含“拉长、停一拍”等指令。这些节拍只能通过说明与日语音频学习；普通话四声也不能代替日语音调。
- 例如“厚恩”只能帮助记忆ほん中的ho与鼻音，“嘎咩恩”也不能准确再现がめん中的me。连读时不在ん后添加元音，不能把恩完整读成另一个汉语音节。不能声称改成这些字就等于标准日语。
- 词卡以完整物品名为单位：ノート是纸质笔记本；ノートパソコン是笔记本电脑；マグカップ是马克杯；鉢植え是盆栽植物；観葉植物是观叶植物。其他识别词先由图片模型提供名称，再从JMdict合法词形、读音、词义候选中选择；未匹配或无法选定时标记待核对并阻止播报。词典匹配仍不能验证照片识别和所有发音。
- 罗马字检查覆盖本表使用的基本音、拗音、促音、拨音分隔和长音符号。未知词的保守转写保留相邻元音ou、ei；不推断词素边界、助词、历史读音或音调。不能处理的写法显示暂缺。

## 参考来源

只引用词形、读音和转写规则；中文释义、例句与谐音为本项目整理，未复制词典的整段解释或录音。

- [美国国会图书馆 Japanese Romanization Table（2022）](https://www.loc.gov/catdir/cpso/romanization/japanese.pdf)：转写中的长音、拨音分隔、促音和假名对照。此表用于文献转写，并非日语发音教材。
- [日本国际交流基金《日本語はつおん》](https://www.jpf.go.jp/j/urawa/j_rsorcs/m_book04.html)：发音学习应区分元音、促音、长音、拨音等。
- [小学馆等词典：モニター](https://kotobank.jp/word/モニター-3188049)、[画面](https://kotobank.jp/word/画面-466878)、[机](https://kotobank.jp/word/机-99156)、[壁](https://kotobank.jp/word/壁-46364)、[本](https://kotobank.jp/word/本-631932)。
- [ノートパソコン](https://kotobank.jp/word/のーとぱそこん-3163096)、[マグ](https://kotobank.jp/word/まぐ-3219049)、[鉢植え](https://kotobank.jp/word/鉢植え-601905)：区分容易混淆的物品名称。

本表整理不等于所有音频已经过人工试听。五个随包日语词音的自动核对记录见 assets/pronunciations/manifest.json；其他词音仍动态合成，质量需要实际试听和眼镜验证。
`;
await writeFile(new URL('../docs/vocabulary.md', import.meta.url), report);
console.log(`已生成 ${WORDS.length} 条词汇核对表。`);

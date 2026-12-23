// Preview-only photo/response fixtures. Never included in an AIX build.
// This exercises Ink's image resource import, image request transport and UI, but
// deliberately does not claim to run a vision model or use a physical camera.
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, relative, extname } from 'node:path';
import { layoutCases } from './layout-cases.mjs';
import { createFlowPreview } from './flow-preview.mjs';
import { readInkRuntimeEntry } from './ink-runtime.mjs';

const root = resolve(import.meta.dirname, '..');
const studio = resolve(root, process.env.AIUI_FIXTURE_PROJECT || 'dist/studio-project');
const runtime = resolve(root, 'node_modules/@yodaos-pkg/ink');
const photoPath = resolve(process.argv[2] || 'test-assets/desk-photo.png');
const fixturePath = resolve(process.argv[3] || 'test-assets/desk-reviewed-objects.json');
const photo = await readFile(photoPath);
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const version = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')).version;
const newWord = process.env.AIUI_NEW_WORD_FIXTURE === '1';
const aiWord = process.env.AIUI_AI_WORD_FIXTURE === '1';
const retryWord = process.env.AIUI_RETRY_FIXTURE === '1';
const tenWords = process.env.AIUI_TEN_WORD_FIXTURE === '1';
const layoutFixture = process.env.AIUI_LAYOUT_FIXTURE === '1';
const performanceFixture = process.env.AIUI_PERFORMANCE_FIXTURE || '';
if (newWord) fixture.objects[3] = { japanese: 'コーヒー', chinese: '咖啡', reading: 'wrong', confidence: 0.99, x: 0.76 };
if (aiWord) fixture.objects[3] = { japanese: 'マグの中身', chinese: '杯中饮料', reading: 'wrong', confidence: 0.99, x: 0.76 };
// Synthetic extra detections test the 10-card UI and retrieval contracts only;
// they are not assertions about objects actually present in the desk photo.
const extraWords = [
  ['', '冰箱', '', /refrigerator/i], ['鏡', '镜子', 'かがみ', /mirror/i],
  ['自転車', '自行车', 'じてんしゃ', /bicycle/i], ['タオル', '毛巾', 'たおる', /towel/i],
  ['キーボード', '键盘', 'きーぼーど', /keyboard/i],
];
if (tenWords) fixture.objects = [...fixture.objects, ...extraWords.map(([japanese, chinese, reading]) =>
  ({ japanese, chinese, reading, confidence: 0.99 }))].map((item, index) => ({ ...item, x: index / 10 }));
if (performanceFixture) {
  const benchmark = JSON.parse(await readFile(resolve(root, 'test-assets/performance-objects.json'), 'utf8'));
  fixture.objects = benchmark.objects.map((item, index) => ({ ...item, visible: true, confidence: 0.98, x: index / 10 }));
  if (performanceFixture === 'mixed') fixture.objects[9].meaning = '';
}
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const photoHash = hash(photo);
const mimeType = extname(photoPath) === '.png' ? 'image/png' : 'image/jpeg';
const port = Number(process.env.AIUI_PHOTO_PREVIEW_PORT || 8789);
const origin = `http://127.0.0.1:${port}`;
const flow = process.env.AIUI_FLOW_PREVIEW === '1' ? await createFlowPreview(root, origin, fixture) : null;
const directSpeech = Boolean(flow) || process.env.AIUI_SPEECH_FIXTURE === 'direct';
const serverSpeech = process.env.AIUI_SPEECH_FIXTURE === 'server';
const evidence = { mode: 'offline-reviewed-fixture', realVisionModel: false,
  physicalCamera: false, photoSource: 'Ink bundled Blob resource', photoSha256: photoHash,
  imageRequests: 0, selectionRequests: 0, imageBytesVerified: false, returnedObjects: fixture.objects.length,
  dictionarySelectionFixture: newWord, aiSupplementFixture: aiWord,
  syntheticTenCardFixture: tenWords, selectionObjectCounts: [] };

async function files(directory, flowId) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) result.push(...await files(path, flowId));
    else {
      const name = relative(studio, path).split('\\').join('/');
      let bytes = await readFile(path);
      if (name === 'speech-config.js') {
        // Never expose the real build credential through an offline fixture.
        bytes = Buffer.from(`export default ${JSON.stringify(directSpeech ? {
          apiKey: 'offline-fixture-key', region: 'cn', model: 'qwen3-tts-flash', voice: 'Cherry', requestIntervalMs: 0,
        } : {})};\n`);
      }
      if (name === 'config.js' && !serverSpeech) {
        bytes = Buffer.from(bytes.toString('utf8')
          .replace(/(["']?speechProvider["']?\s*:\s*)["'][^"']*["']/, (_, prefix) => prefix + JSON.stringify(directSpeech ? 'bailian' : 'host'))
          .replace(/(["']?speechEndpoint["']?\s*:\s*)["'][^"']*["']/, (_, prefix) => prefix + "''")
          .replace(/(["']?bailianSpeech["']?\s*:\s*)\{\}/, (_, prefix) => prefix + "{ apiKey: 'offline-fixture-key', requestIntervalMs: 0 }"));
      }
      if (name === 'pages/index/index.ink') {
        // Label this preview honestly without changing the packaged app.
        bytes = Buffer.from(bytes.toString('utf8')
          .replace('<text class="tag">实景学习</text>', '<text class="tag">离线联调</text>')
          .replace('这次，认识眼前的这些物品', tenWords ? '十卡模拟结果 · 未调用线上模型' : '本张照片的校对词卡 · 未调用线上模型'));
      }
      if (name === 'modules/services.js') {
        bytes = Buffer.from("import fixturePhoto from '../fixtures/desk-photo.png';\n" + bytes.toString('utf8')
          .replace(/  async function capture\(\) \{[\s\S]*?\n  }\n(?=\n  async function)/,
            '  async function capture() { return fixturePhoto; }\n'));
        if (directSpeech || serverSpeech) bytes = Buffer.from(bytes.toString('utf8').replace(
          'await play((audio) => audio.setBuffer(bytes), playing);',
          "await play((audio) => audio.setBuffer(bytes), playing); console.log('PHOTO_TEST_DIRECT_PLAYBACK_COMPLETED');"));
      }
      if (name === 'modules/page.js') {
        bytes = Buffer.from(bytes.toString('utf8').replace('    onLoad() {', `    onLoad() {
          const setData = this.setData.bind(this);
          this.setData = (patch) => {
            setData(patch);
            const ui = JSON.stringify({screen:this.data.screen,phase:this.data.capturePhase,index:this.data.index,ready:this.data.readyCount,total:this.data.cards.length,audio:this.data.audioPhase,practiced:this.data.listenedCount});
            if(ui !== this._fixtureUi) { this._fixtureUi = ui; console.log('PHOTO_TEST_UI',ui); }
            if(this.data.screen==='cards' && this.data.capturePhase==='ready' && this.data.cards.length) {
              const card = this.data.current;
              const snapshot = JSON.stringify({japanese:card.japanese,reading:card.reading,dictionaryStatus:card.dictionaryStatus,loadState:card.loadState,loadIssue:card.loadIssue,status:this.data.currentStatus,partOfSpeech:card.partOfSpeech});
              if(snapshot !== this._fixtureCard || this.data.index !== this._fixtureCardIndex) {
                this._fixtureCard=snapshot; this._fixtureCardIndex=this.data.index;
                console.log('PHOTO_TEST_CARD_INDEX',this.data.index); console.log('PHOTO_TEST_CARD_STATE',snapshot);
              }
            }
          };
          console.log('DEVICE_SPEECH_API', JSON.stringify({synthesis: typeof speechSynthesis, synthesize: typeof globalThis.speechSynthesis?.synthesize, speak: typeof globalThis.speechSynthesis?.speak, player: typeof SpeechAudioPlayer, utterance: typeof SpeechSynthesisUtterance}));`)
          .replace("function message(error, context = 'capture') {", "function message(error) { console.warn('PHOTO_TEST_FAILURE', error?.name, error?.message);"));
        if (layoutFixture) bytes = Buffer.from('const layoutCases = ' + JSON.stringify(layoutCases) + ';\n' + bytes.toString('utf8').replace(
          '    onKeyUp(event) {', `    onKeyUp(event) {
            if (event.code === 'KeyL') {
              event.preventDefault(); this.cancelWork();
              this._layoutIndex = ((this._layoutIndex ?? -1) + 1) % layoutCases.length;
              const fixture = layoutCases[this._layoutIndex];
              this.refreshCards(fixture.cards || [], fixture.index || 0);
              this.setData({ screen: fixture.screen, capturePhase: fixture.capturePhase || 'ready', audioPhase: fixture.audioPhase || 'idle', captureAction: 'capture' });
              this.showNotice(fixture.notice || '', !!fixture.noticeError);
              if (fixture.screen === 'capture' && fixture.capturePhase) this.startLoading();
              console.log('LAYOUT_FIXTURE', fixture.name); return;
            }`));
      }
      if(flow) bytes=flow.transform(name,bytes,flowId);
      result.push({ path: name, base64: bytes.toString('base64') });
    }
  }
  return result;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin);
    if(flow && await flow.handle(req,res,url))return;
    if (url.pathname === '/') {
      const shell = await readFile(resolve(root, 'tools/preview-shell.html'), 'utf8');
      const entries = await files(studio,flow?.createSession());
      entries.push({ path: 'fixtures/desk-photo.png', base64: photo.toString('base64') });
      const configuration = { mode: 'static', inkRuntimeVersion: '0.18.0', initialState: {
        appId: 'aiui-japanese-coach', sourceName: '照片离线联调', sourceKind: 'directory',
        title: `照片 → ${fixture.objects.length}张日语词卡`, version, files: entries,
      } };
      const capabilities = `window.__PHOTO_TEST_CAPABILITIES__ = {
        speech: {
          speak: (request) => {
            const evidence = {text: request.text, mode: request.mode, path: 'speak', completed: false, testToneOnly: true};
            window.__PHOTO_TEST_SPEECH__ = evidence;
            const context = new AudioContext();
            window.__PHOTO_TEST_AUDIO__ = context;
            const oscillator = context.createOscillator();
            const gain = context.createGain();
            oscillator.frequency.value = 440;
            gain.gain.value = 0.06;
            oscillator.connect(gain); gain.connect(context.destination);
            oscillator.onended = () => { evidence.completed = true; context.close(); };
            return context.resume().then(() => { oscillator.start(); oscillator.stop(context.currentTime + 0.3); });
          },
          cancelSpeak: () => { const context = window.__PHOTO_TEST_AUDIO__; if (context?.state !== 'closed') return context?.close(); },
          synthesize: (request) => {
            window.__PHOTO_TEST_SPEECH__ = {text: request.text, completed: false, testToneOnly: true};
            window.__PHOTO_TEST_TONE_TIMER__ = setTimeout(() => {
              const target = window.__PHOTO_TEST_VIEW__.hostCapabilitiesTarget;
              const samples = new Int16Array(7200);
              for (let index = 0; index < samples.length; index++) samples[index] = Math.sin(index * 2 * Math.PI * 440 / 24000) * 2000;
              target.dispatchEvent(new CustomEvent('speech.synthesisChunk', {detail: {synthesisId: request.synthesisId, sequence: 0, audio: new Uint8Array(samples.buffer), cues: []}}));
              target.dispatchEvent(new CustomEvent('speech.synthesisEnd', {detail: {synthesisId: request.synthesisId, durationMs: 300}}));
              window.__PHOTO_TEST_SPEECH__.completed = true;
            }, 300);
            return {synthesisId: request.synthesisId, mimeType: 'audio/pcm', audioConfig: {format: 'pcm', sampleRate: 24000, channels: 1, sampleFormat: 's16'}, language: 'und', subtitleGranularity: 'none'};
          },
          abortSynthesis: () => { clearTimeout(window.__PHOTO_TEST_TONE_TIMER__); }
        },
        languageModel: {getConfig: () => ({endpoint: ${JSON.stringify(origin + '/fixture-model')}, defaultModel: 'offline-reviewed-fixture', apiStyle: 'openai-chat-completions'})}
      };`;
      const description = performanceFixture || tenWords || layoutFixture
        ? '测试使用模拟物品清单或注入的界面状态，物品不一定出现在下方照片中。用于验证十词处理、分批出卡和界面布局，不用于衡量识别准确率。'
        : '测试图由 AI 生成，词卡由助手查看图片后校对。点击下方「拍一张」读取该照片，再切换五张词卡。此模式验证图片传递与界面流程，不能证明自动识别准确率。';
      const panel = `<section style="border:1px solid #415653;border-radius:12px;padding:18px;margin-bottom:20px;background:#14201e"><strong style="color:#b1eec9">离线照片联调 · 没有调用线上识别模型</strong><p style="line-height:1.7">${description}</p><img src="/test-photo" alt="日语学习测试桌面照片" style="display:block;width:min(100%,700px);border-radius:8px"><p style="font-size:13px;opacity:.7">开发测试数据 · 语音操控已关闭</p></section>`;
      const html = shell.replace('__AIUI_PREVIEW_CONFIG__', JSON.stringify(configuration).replace(/</g, '\\u003c'))
        .replace('      let currentView = null;', `      let currentView = null;\n${capabilities}`)
        .replace('          canvas: currentCanvas,', '          canvas: currentCanvas,\n          loopbackRoutingPolicy: "native",\n          hostCapabilities: window.__PHOTO_TEST_CAPABILITIES__,')
        .replace('        currentView = view;', '        currentView = view; window.__PHOTO_TEST_VIEW__ = view;')
        .replace('      <section class="layout">', panel.replace('语音操控已关闭', '语音操控已关闭 · 播报为测试提示音，不是日语示范音') + '<section class="layout">');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(flow && url.searchParams.has('embed') ? flow.embed(html) : html); return;
    }
    if (url.pathname === '/test-photo') {
      res.writeHead(200, { 'Content-Type': mimeType }); res.end(photo); return;
    }
    if (url.pathname === '/evidence') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(evidence, null, 2)); return;
    }
    if (url.pathname === '/fixture-model' && req.method === 'POST') {
      if(flow)await flow.beforeModel();
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) { res.writeHead(413); res.end(); return; }
        chunks.push(chunk);
      }
      const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const lastContent = request.messages?.[request.messages.length - 1]?.content;
      const last = typeof lastContent === 'string' ? lastContent : lastContent?.find((part) => part.type === 'text')?.text;
      let response;
      if (typeof last === 'string' && last.includes('现在进行第二轮词典词义核对')) {
        evidence.selectionRequests++;
        const items = JSON.parse(last.slice(last.lastIndexOf('如下：\n') + 4));
        evidence.selectionObjectCounts.push(items.length);
        response = tenWords ? { choices: items.map((item) => {
          const word = extraWords.find((row) => row[1] === item.chinese);
          const candidate = word && item.candidates.find((value) => word[3].test(value.gloss));
          if (!candidate && item.chinese === '冰箱') return { objectId: item.objectId, source: 'lookup', candidateKey: null,
            japanese: '冷蔵庫', reading: 'れいぞうこ', chinese: '冰箱', visible: true, confidence: 0.99 };
          return { objectId: item.objectId, source: 'dictionary', candidateKey: candidate?.key || null,
            chinese: item.chinese, chinesePronunciation: '', confidence: 0.99 };
        }) } : retryWord && evidence.selectionRequests === 1 ? { invalidFixtureReply: true } : { choices: items.map((item) => aiWord ? ({ objectId: item.objectId, source: 'ai',
          candidateKey: null, visible: true, japanese: 'コーヒー', reading: 'こーひー', chinese: '咖啡',
          romaji: 'kōhī', chinesePronunciation: '', confidence: 0.99 }) : ({ objectId: item.objectId,
          candidateKey: item.candidates.find((candidate) => /coffee/i.test(candidate.gloss))?.key || null,
          chinese: '咖啡', romaji: 'kōhī', chinesePronunciation: '', confidence: 0.99 })) };
        if (performanceFixture) {
          await new Promise((resolve) => setTimeout(resolve, 1800));
          response = { choices: items.map((item) => ({ objectId: item.objectId, source: 'dictionary',
            candidateKey: item.candidates.find((candidate) => /charger/.test(candidate.gloss))?.key || null,
            chinese: '充电器', confidence: 0.98 })) };
        }
      }
      const image = request.messages?.flatMap((message) => Array.isArray(message.content) ? message.content : [])
        .find((part) => part.type === 'image_url')?.image_url?.url;
      const match = typeof image === 'string' && image.match(/^data:image\/(?:png|jpeg);base64,(.+)$/s);
      if (!response) evidence.imageRequests += 1;
      evidence.imageBytesVerified = Boolean(match && hash(Buffer.from(match[1], 'base64')) === photoHash);
      if (!evidence.imageBytesVerified) { res.writeHead(422); res.end('Photo bytes do not match'); return; }
      const event = (delta, finish_reason = null) => 'data: ' + JSON.stringify({
        id: 'offline-fixture', object: 'chat.completion.chunk', model: 'offline-reviewed-fixture',
        choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n';
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.end(event({ role: 'assistant', content: JSON.stringify(response || { objects: fixture.objects }) }) + event({}, 'stop') + 'data: [DONE]\n\n');
      return;
    }
    if (url.pathname.startsWith('/runtime/')) {
      const file = resolve(runtime, decodeURIComponent(url.pathname.slice('/runtime/'.length)));
      if (!file.startsWith(runtime + '/')) { res.writeHead(404); res.end(); return; }
      const types = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.woff2': 'font/woff2' };
      res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' });
      res.end(file === resolve(runtime, 'index.js') ? await readInkRuntimeEntry(runtime) : await readFile(file)); return;
    }
    res.writeHead(404); res.end('Not found');
  } catch (error) { res.writeHead(500); res.end(error.message); }
});
server.listen(port, '127.0.0.1', () => console.log(`照片离线联调：${origin}（相机与模型均为测试夹具，官方 Ink WASM 与本地兼容封装）`));

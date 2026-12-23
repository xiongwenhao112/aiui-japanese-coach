// Offline UI contract test: official Ink renderer, fixture dictionary/feedback.
// Does not submit public feedback or claim a glasses test.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { cp, mkdir, readFile, writeFile, rm, mkdtemp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
const root = resolve(import.meta.dirname, '..');
const output = resolve(root, 'output/feedback-ui-0.8.0');
await mkdir(output, { recursive: true });
const project = await mkdtemp(resolve(tmpdir(), 'aiui-feedback-preview-'));
let server, browser;
const logs = [], errors = [];
try {
  await cp(resolve(root, process.env.AIUI_FIXTURE_PROJECT || 'dist/studio-online-0.7.0'), project, { recursive: true });
  await cp(resolve(root, 'pages/index/index.ink'), resolve(project, 'pages/index/index.ink'));
  let source = await readFile(resolve(root, 'modules/page.js'), 'utf8');
  source = source.replace('      this._ticket = 0;', `
      const originalSetData = this.setData.bind(this);
      this.setData = (patch) => { originalSetData(patch); console.log('FEEDBACK_STATE', JSON.stringify({screen:this.data.screen,notice:this.data.notice,sourceAction:this.data.sourceAction,feedbackIndex:this.data.feedbackIndex,feedbackDone:this.data.feedbackDone})); };
      this._ticket = 0;`).replace('      this._lastNavigation = null;', `
      this._lastNavigation = null;
      this.refreshCards([{id:'book',japanese:'本',reading:'ほん',romaji:'hon',chinese:'书',partOfSpeech:'名词',dictionaryStatus:'matched',dictionaryCandidate:'100:0:0',dictionaryEdition:'test',loadState:'ready'}]);
      this.setData({screen:'cards'});`);
  await writeFile(resolve(project, 'modules/page.js'), source);
  await writeFile(resolve(project, 'modules/dictionary-assets.js'), `let calls = 0; export function createBundledDictionary(){return {info:{edition:'test',entries:218927},cancel(){},clear(){},async submitFeedback(card, category){console.log('FEEDBACK_REQUEST',category); if(++calls===1)throw Error('fixture outage'); return {status:'pending',id:'fixture'};}};}`);
  server = spawn(process.execPath, ['tools/photo-fixture-preview.mjs'], { cwd: root, env: { ...process.env, AIUI_FIXTURE_PROJECT: project, AIUI_PHOTO_PREVIEW_PORT: '8796' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(Error('Preview timeout')), 10000); server.stdout.on('data', (data) => { if (String(data).includes('127.0.0.1:8796')) { clearTimeout(timer); resolve(); } }); server.once('error', reject); });
  browser = await chromium.launch({ headless: true });
  for (const [width, height] of [[480,352],[640,480]]) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 }, deviceScaleFactor: 2 });
    const states = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (entry) => { const text=entry.text(); logs.push(text); if(entry.type()==='error')errors.push(text); const match=text.match(/FEEDBACK_STATE\s+(\{.*\})/); if(match)states.push(JSON.parse(match[1])); });
    await page.goto('http://127.0.0.1:8796/'); await page.waitForFunction(() => window.__PHOTO_TEST_VIEW__?.isRunning());
    await page.evaluate(({width,height})=>window.__PHOTO_TEST_VIEW__.setViewport(width,height,{scaleFactor:2,layoutMode:'bounded',resetScroll:true}),{width,height});
    const press=async(key)=>{await page.keyboard.press(key);await page.waitForTimeout(220);};
    await press('Backspace'); await press('ArrowUp'); await press('Enter'); await press('ArrowUp');
    assert.equal(states.at(-1).sourceAction,'feedback');
    await page.locator('#preview-canvas').screenshot({path:resolve(output,`${width}-sources.png`)});
    await press('Enter'); assert.equal(states.at(-1).screen,'feedback');
    await press('ArrowDown'); await press('Enter'); assert.match(states.at(-1).notice,/未提交成功/);
    await page.locator('#preview-canvas').screenshot({path:resolve(output,`${width}-error.png`)});
    await press('Enter'); assert.equal(states.at(-1).feedbackDone,true);
    await page.locator('#preview-canvas').screenshot({path:resolve(output,`${width}-received.png`)});
    await press('Enter'); assert.equal(states.at(-1).screen,'sources');
    await press('Backspace'); assert.equal(states.at(-1).screen,'capture');
    await page.close();
  }
  assert.deepEqual(errors, []);
  await writeFile(resolve(output,'report.json'),JSON.stringify({runtime:'official Ink',backend:'offline fixture',physicalGlasses:false,viewports:[[480,352],[640,480]],scenarios:['source selection','chosen category','failed request','retry receipt','back'],errors},null,2));
  await writeFile(resolve(output,'runtime.log'),logs.join('\n'));
  console.log('Feedback UI passed, screenshots:',output);
} finally { await browser?.close(); server?.kill(); await rm(project,{recursive:true,force:true}); }

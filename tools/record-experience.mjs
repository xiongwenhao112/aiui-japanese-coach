import { chromium } from 'playwright';
import { writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const root=resolve(import.meta.dirname,'..');
const output=resolve(root,'output/capture-guidance-0.6.2');
await mkdir(output,{recursive:true});
const browser=await chromium.launch({headless:true});
const page=await browser.newPage({viewport:{width:480,height:352},deviceScaleFactor:2});
const ui=[],cards=[],errors=[],logs=[],chapters=[];
let completed=0;
page.on('pageerror',e=>errors.push(e.message));
page.on('console',e=>{
  const text=e.text();logs.push(text);
  if(e.type()==='error'&&!/status of 503/.test(text))errors.push(text);
  const state=text.match(/PHOTO_TEST_UI\s+(\{.*?\})/);if(state)ui.push(JSON.parse(state[1]));
  const card=text.match(/PHOTO_TEST_CARD_STATE\s+(\{.*?\})/);if(card)cards.push(JSON.parse(card[1]));
  if(text.includes('PHOTO_TEST_DIRECT_PLAYBACK_COMPLETED'))completed++;
});
const wait=async(predicate,label,ms=20000)=>{
  const end=Date.now()+ms;
  while(!predicate()&&Date.now()<end)await page.waitForTimeout(70);
  assert(predicate(),label);
};
try{
  await page.goto('http://127.0.0.1:8794/?embed=1',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>window.__PHOTO_TEST_VIEW__?.isRunning());
  await page.waitForTimeout(800);
  const canvas=page.locator('#preview-canvas');
  await page.evaluate(()=>{
    const source=document.querySelector('#preview-canvas');
    const stage=document.createElement('canvas');stage.width=960;stage.height=832;
    const ctx=stage.getContext('2d');
    const recording={stage,title:'01 / 对准并拍照',detail:'拍照学日语 · 轻触确认，开始拍摄',chunks:[],started:performance.now()};
    const draw=()=>{
      ctx.fillStyle='#000';ctx.fillRect(0,0,960,832);ctx.drawImage(source,0,0,960,704);
      ctx.fillStyle='#131e17';ctx.fillRect(0,704,960,128);
      ctx.fillStyle='#354e3d';ctx.fillRect(0,704,960,1);
      ctx.font='500 22px "PingFang SC",sans-serif';ctx.fillStyle='#d6f2dd';ctx.fillText(recording.title,36,749);
      ctx.font='18px "PingFang SC",sans-serif';ctx.fillStyle='#9db7a5';ctx.fillText(recording.detail,36,788);
      ctx.font='12px monospace';ctx.fillStyle='#6c8976';ctx.textAlign='right';ctx.fillText('INK PREVIEW · v0.6.2',924,817);ctx.textAlign='left';
    };
    draw();recording.timer=setInterval(draw,50);
    recording.stream=stage.captureStream(20);
    const mime=['video/webm;codecs=vp9','video/webm;codecs=vp8'].find(type=>MediaRecorder.isTypeSupported(type));
    if(!mime)throw Error('Browser video recording unavailable');
    recording.recorder=new MediaRecorder(recording.stream,{mimeType:mime,videoBitsPerSecond:1400000});
    recording.recorder.ondataavailable=e=>{if(e.data.size)recording.chunks.push(e.data);};
    recording.recorder.start(250);window.__FLOW_RECORDING__=recording;
  });
  const caption=async(title,detail,id)=>{
    const time=await page.evaluate(({title,detail})=>{const r=window.__FLOW_RECORDING__;r.title=title;r.detail=detail;return(performance.now()-r.started)/1000;},{title,detail});
    if(id)chapters.push({id,title,time:Number(time.toFixed(3))});
  };
  const shot=name=>canvas.screenshot({path:resolve(output,name+'.png')});
  await caption('01 / 对准并拍照','对准眼前清晰的物品，轻触开始。','capture');
  await shot('capture-home');
  const poster=await page.evaluate(()=>window.__FLOW_RECORDING__.stage.toDataURL('image/png'));
  await writeFile(resolve(output,'poster.png'),Buffer.from(poster.split(',')[1],'base64'));
  await page.waitForTimeout(1600);
  await canvas.click({position:{x:240,y:232}});
  await wait(()=>ui.at(-1)?.phase==='capturing','Photo-in-progress state must be visible');
  const cameraStarted=Date.now();
  await caption('01 / 保持视线稳定','此时还没有拍完，收到照片后才提示可以移动。');
  await page.waitForTimeout(700);await shot('capture-hold');
  await wait(()=>ui.at(-1)?.phase==='recognizing','Photo callback must precede recognition');
  assert(Date.now()-cameraStarted>=2600);
  await caption('02 / 拍好后，再识别','拍照完成，可以自然移动；词条和发音一起准备。','loading');
  await shot('photo-complete');
  await wait(()=>ui.some(s=>s.total===3&&s.ready>0),'Prepared audio must count toward progress');
  await shot('loading-progress');
  await wait(()=>ui.at(-1)?.screen==='cards','Enter cards after settled preparation');
  assert.equal(ui.at(-1).ready,2);assert.equal(completed,0);
  await caption('03 / 点选听音','书的发音已预加载，点选即可播放。','learn');
  await shot('ready-book');await page.waitForTimeout(1200);
  await canvas.click({position:{x:240,y:160}});await wait(()=>completed===1,'Book playback');
  await page.waitForTimeout(1100);
  await canvas.focus();await page.keyboard.press('ArrowRight');
  await caption('03 / 每次滑动，只切一张','切换到苹果；同样直接使用准备好的日语词音。');
  await wait(()=>ui.at(-1)?.index===1,'Apple card selected');await page.waitForTimeout(1100);
  await canvas.click({position:{x:240,y:160}});await wait(()=>completed===2,'Apple playback');
  await page.waitForTimeout(1000);await canvas.focus();await page.keyboard.press('ArrowRight');
  await wait(()=>ui.at(-1)?.index===2,'Phone card selected');
  assert.equal(cards.at(-1).loadState,'failed');
  assert.equal(cards.at(-1).status,'发音未就绪 · 点选重试');
  await caption('04 / 只重试这个词','这里模拟手机发音加载失败，其他词仍可正常学习。','retry');
  await shot('audio-failure');await page.waitForTimeout(1800);
  await canvas.click({position:{x:240,y:160}});
  await caption('04 / 点选后，重新准备发音','复用已确认词条，不重新拍照，也不重跑其他词。');
  await page.waitForTimeout(350);await shot('single-retry');
  await wait(()=>completed===3,'Phone retry autoplays');
  assert.equal(ui.at(-1).ready,3);assert.equal(cards.at(-1).loadState,'ready');
  await caption('04 / 已就绪，可直接重听','状态恢复为已听过；再次点选会播放缓存音频。');
  await page.waitForTimeout(1000);await canvas.click({position:{x:240,y:160}});
  await wait(()=>completed===4,'Cached phone replay');await page.waitForTimeout(1200);
  await caption('05 / 返回，再拍一张','双击返回拍照页，开始下一次学习。','return');
  await canvas.focus();await page.keyboard.press('Backspace');
  await wait(()=>ui.at(-1)?.screen==='capture','Return to capture');await page.waitForTimeout(1500);
  await page.keyboard.press('Enter');await wait(()=>ui.at(-1)?.phase==='capturing','Second camera starts');
  await caption('05 / 拍照中也可以取消','轻触或双击取消，迟到的照片不会覆盖当前界面。');
  await page.waitForTimeout(1000);await page.keyboard.press('Backspace');
  await page.waitForTimeout(2500);assert.equal(ui.at(-1).phase,'ready');assert.equal(ui.at(-1).screen,'capture');
  await caption('本轮结束 / 继续观察眼前世界','拍照时保持稳定，拍好后安心等待词卡就绪。');
  await page.waitForTimeout(1600);
  const result=await page.evaluate(async()=>{
    const r=window.__FLOW_RECORDING__;
    await new Promise(resolve=>{r.recorder.onstop=resolve;r.recorder.stop();});
    clearInterval(r.timer);r.stream.getTracks().forEach(t=>t.stop());
    const blob=new Blob(r.chunks,{type:r.recorder.mimeType});
    const base64=await new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.readAsDataURL(blob);});
    return {base64,duration:(performance.now()-r.started)/1000,mime:r.recorder.mimeType};
  });
  assert.deepEqual(errors,[]);
  const bytes=Buffer.from(result.base64,'base64');await writeFile(resolve(output,'walkthrough.webm'),bytes);
  const report={version:'0.6.2',officialRuntime:'Ink 0.18.0',duration:Number(result.duration.toFixed(2)),bytes:bytes.length,mime:result.mime,
    dimensions:[960,832],audio:false,chapters,completedPlaybacks:completed,errors,ui,cards,
    scope:'Screen recording of official Ink with production UI and application flow. Camera/vision/one speech failure are explicit fixtures; real online dictionary; existing Japanese recordings. No paid model calls, no physical glasses, not a speed benchmark.'};
  await writeFile(resolve(output,'walkthrough.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({duration:report.duration,bytes:bytes.length,chapters,completed,errors},null,2));
}catch(error){await writeFile(resolve(output,'recording-failure.log'),logs.join('\n'));await page.screenshot({path:resolve(output,'recording-failure.png')});throw error;}
finally{await browser.close();}

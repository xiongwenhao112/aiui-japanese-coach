// Design review only. Route every speech request to local, existing recordings;
// never send the fixture key or a recording request to a live speech provider.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export async function createFlowPreview(root, origin, fixture) {
  fixture.objects = [fixture.objects[0], fixture.objects[2], fixture.objects[3]];
  const apple = await readFile(resolve(root,'output/speech-direct-test/japanese-apple.wav'));
  const phone = await readFile(resolve(root,'output/speech-content/verified-final/phone-1.wav'));
  const sessions = new Map();
  const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
  const json = (res,body,status=200) => { res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(body)); };
  const serve = async (req,res,path,type) => {
    let bytes;
    try { bytes=await readFile(resolve(root,path)); } catch {res.writeHead(404);res.end('Recording is being prepared.');return;}
    const range=req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    if(range){
      const start=Number(range[1]),end=Math.min(range[2]?Number(range[2]):bytes.length-1,bytes.length-1);
      if(start>=bytes.length||end<start){res.writeHead(416,{'Content-Range':`bytes */${bytes.length}`});res.end();return;}
      res.writeHead(206,{'Content-Type':type,'Accept-Ranges':'bytes','Content-Range':`bytes ${start}-${end}/${bytes.length}`,'Content-Length':end-start+1});res.end(bytes.subarray(start,end+1));return;
    }
    res.writeHead(200,{'Content-Type':type,'Accept-Ranges':'bytes','Content-Length':bytes.length,'Cache-Control':'no-store'});res.end(bytes);
  };
  return {
    createSession(){const id=randomUUID();if(sessions.size>=16)sessions.delete(sessions.keys().next().value);sessions.set(id,{failed:false,clips:new Map(),requests:0});return id;},
    transform(name,bytes,id){
      let source=bytes.toString('utf8');
      if(name==='modules/services.js') source=source.replace('async function capture() { return fixturePhoto; }',
        'async function capture() { const ticket=visionGeneration; await new Promise(resolve=>setTimeout(resolve,3000)); assertVision(ticket); return fixturePhoto; }');
      if(name==='modules/speech-network.js'){
        source=source.replace('export function createSpeechRequest(', 'function createNativeSpeechRequest(');
        source+=`\nexport function createSpeechRequest(deviceApis) {
          const native = createNativeSpeechRequest(deviceApis);
          const request = (url,options={}) => native(${JSON.stringify(origin+'/fixture-speech?session='+id+'&target=')} + encodeURIComponent(url),
            {...options,headers:{'Content-Type':'application/json'}});
          request.transport='local-recording-fixture'; return request;
        }\n`;
      }
      return ['modules/services.js','modules/speech-network.js'].includes(name)?Buffer.from(source):bytes;
    },
    async beforeModel(){await delay(1100);},
    embed(html){
      return html.replace('</head>',`<style>
        html,body{margin:0!important;padding:0!important;width:480px!important;height:352px!important;min-height:0!important;background:#000!important;overflow:hidden!important;}
        .page,.layout,.preview-card,.preview-shell,.canvas-frame{margin:0!important;padding:0!important;width:480px!important;height:352px!important;border:0!important;border-radius:0!important;background:#000!important;box-shadow:none!important;display:block!important;}
        .hero,.sidebar,.controls-panel,.page>section:not(.layout){display:none!important;} canvas{width:480px!important;height:352px!important;background:#000!important;}
      </style></head>`).replaceAll('currentCanvas.focus();','currentCanvas.focus({preventScroll:true});');
    },
    async handle(req,res,url){
      const routes={
        '/experience':['tools/experience-gallery.html','text/html; charset=utf-8'],
        '/walkthrough.webm':['output/capture-guidance-0.6.2/walkthrough.webm','video/webm'],
        '/walkthrough.mp4':['output/capture-guidance-0.6.2/walkthrough.mp4','video/mp4'],
        '/walkthrough.json':['output/capture-guidance-0.6.2/walkthrough.json','application/json'],
        '/poster.png':['output/capture-guidance-0.6.2/poster.png','image/png'],
      };
      if(routes[url.pathname]){await serve(req,res,...routes[url.pathname]);return true;}
      if(url.pathname==='/favicon.ico'){res.writeHead(204);res.end();return true;}
      if(url.pathname!=='/fixture-speech')return false;
      const session=sessions.get(url.searchParams.get('session'));
      if(!session){json(res,{message:'Preview session expired; reload preview.'},410);return true;}
      let target;
      try{target=new URL(url.searchParams.get('target'));}catch{json(res,{},400);return true;}
      if(req.method==='GET'){
        const clip=session.clips.get(target.href);
        if(!clip){json(res,{},404);return true;}
        res.writeHead(200,{'Content-Type':'audio/wav','Content-Length':clip.bytes.length});res.end(clip.bytes);return true;
      }
      if(req.method!=='POST'||target.hostname!=='dashscope.aliyuncs.com'){json(res,{},400);return true;}
      const chunks=[];let size=0;
      for await(const chunk of req){size+=chunk.length;if(size>32768){json(res,{},413);return true;}chunks.push(chunk);}
      const body=JSON.parse(Buffer.concat(chunks).toString());
      if(body.model==='qwen3-asr-flash'){
        const clip=session.clips.get(body.messages?.[0]?.content?.[0]?.input_audio?.data);
        if(!clip){json(res,{},400);return true;}
        json(res,{choices:[{message:{content:clip.text},finish_reason:'stop'}]});return true;
      }
      if(body.input?.language_type!=='Japanese'){json(res,{},400);return true;}
      const text=String(body.input.text||'');
      const isPhone=/スマートフォン|すまーとふぉん/.test(text),isApple=/林檎|りんご/.test(text);
      if(!isPhone&&!isApple){json(res,{},422);return true;}
      await delay(1000);
      // One intentional per-browser failure exposes the single-card retry path.
      if(isPhone&&!session.failed){session.failed=true;json(res,{message:'Simulated pronunciation service failure'},503);return true;}
      const clipUrl=`https://demo.oss-cn-beijing.aliyuncs.com/${url.searchParams.get('session')}/${++session.requests}.wav`;
      session.clips.set(clipUrl,{bytes:isPhone?phone:apple,text});
      json(res,{output:{audio:{url:clipUrl}}});return true;
    },
  };
}

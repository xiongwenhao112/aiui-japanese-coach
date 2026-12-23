import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

test('local lexicon service retains per-request bounds and rejects excess items without silently processing a prefix',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'aiui-lexicon-bounds-'));
  const data=join(folder,'lexicon.jsonl'),learned=join(folder,'learned.jsonl');
  await writeFile(data,JSON.stringify({key:'1476410:0:0',japanese:'箸',reading:'はし',romaji:'hashi',posZh:'名词',
    pos:['n'],glossZh:'筷子',glossEn:'chopsticks',audio:'fixture.wav',common:true})+'\n');
  await writeFile(learned,'');
  const source=`import {Server} from 'node:http';const listen=Server.prototype.listen;
    Server.prototype.listen=function(...args){this.once('listening',()=>console.log(JSON.stringify({testPort:this.address().port})));
      return listen.apply(this,args);};await import(${JSON.stringify(new URL('../lexicon-service/server.mjs',import.meta.url).href)});`;
  const child=spawn(process.execPath,['--input-type=module','--eval',source],{env:{LEXICON_HOST:'127.0.0.1',LEXICON_PORT:'0',
    LEXICON_DATA:data,LEXICON_LEARNED:learned,LEXICON_AUDIO:join(folder,'audio'),LEXICON_NATIVE:join(folder,'native')},stdio:['ignore','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null){const exited=once(child,'exit');child.kill('SIGTERM');await exited;}
    await rm(folder,{recursive:true,force:true});});
  const port=await new Promise((resolve,reject)=>{
    let pending='';const timer=setTimeout(()=>reject(Error('Local lexicon did not start')),3000);
    child.on('error',error=>{clearTimeout(timer);reject(error);});
    child.on('exit',code=>{clearTimeout(timer);reject(Error(`Local lexicon exited: ${code}`));});
    child.stdout.on('data',chunk=>{pending+=chunk;for(;;){const index=pending.indexOf('\n');if(index<0)break;
      const line=pending.slice(0,index);pending=pending.slice(index+1);let event;try{event=JSON.parse(line);}catch{continue;}
      if(event.testPort){clearTimeout(timer);resolve(event.testPort);}}});
  });
  const send=(path,items)=>fetch(`http://127.0.0.1:${port}${path}`,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({items}),signal:AbortSignal.timeout(3000)});
  const items=Array.from({length:13},(_,i)=>({id:`d${i}`,japanese:'箸',reading:'はし',chinese:'筷子',meaning:'chopsticks'}));
  const good=await send('/v1/resolve',items.slice(0,12));assert.equal(good.status,200);assert.equal((await good.json()).results.length,12);
  const excess=await send('/v1/resolve',items);assert.equal(excess.status,400);
  assert.deepEqual(await excess.json(),{error:'too many items'});
  const learnedItems=Array.from({length:11},(_,i)=>({japanese:`物${i}`,reading:'もの',glossZh:`物品${i}`,source:'ai'}));
  assert.equal((await send('/v1/learn',learnedItems)).status,400);
  assert.equal(await readFile(learned,'utf8'),'','An oversized request must not write the first ten words');
  await assert.rejects(send('/v1/resolve',[{...items[0],meaning:'x'.repeat(9000)}]));
});

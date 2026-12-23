import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLexiconResolver, validatedResolutions } from '../modules/lexicon-resolve.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
const row = { key:'1476410:0:0', japanese:'箸', reading:'はし', pos:['n'], glossZh:'筷子', glossEn:'chopsticks' };
const drafts = count => Array.from({ length:count }, (_, i) => ({ id:`d${i}`, japanese:'箸', reading:'はし',
  chinese:'筷子', meaning:'chopsticks', visible:true, confidence:.98 }));
const reply = (items, edition = 'fixture') => ({ edition, results:items.map(item => ({ id:item.id, status:'hit', row })) });
const settings = { endpoint:'https://example.test/v1/resolve', timeoutMs:1000 };

test('all 47 drafts resolve in serial bounded batches and preserve identity validation beyond thirty', async () => {
  let active = 0, peak = 0; const batches = [], signals = [];
  const resolver = createLexiconResolver(settings, async (_url, options) => {
    active++; peak=Math.max(peak,active); signals.push(options.signal);
    const {items}=JSON.parse(options.body); batches.push(items);
    assert(items.length<=10); assert(Buffer.byteLength(options.body)<=8192);
    return {ok:true,async json(){await flush();active--;return reply(items);}};
  });
  const input = drafts(47), result = await resolver.resolve(input);
  assert.deepEqual(batches.map(batch=>batch.length),[10,10,10,10,7]);
  assert.deepEqual(batches.flat().map(item=>item.id),input.map(item=>item.id));
  assert.deepEqual(result.results.map(item=>item.id),input.map(item=>item.id));
  assert.equal(validatedResolutions(result,input).size,47);
  assert.equal(peak,1); assert.equal(new Set(signals).size,1);
});

test('batch planning uses UTF-8 payload bytes and never truncates a large item to make it fit', async () => {
  const batches=[];
  const resolver=createLexiconResolver(settings,async(_url,options)=>{
    assert(Buffer.byteLength(options.body)<=8192);
    const {items}=JSON.parse(options.body);batches.push(items);return{ok:true,json:async()=>reply(items)};
  });
  const input=drafts(13).map(item=>({...item,chinese:'字'.repeat(1000)}));
  const result=await resolver.resolve(input);
  assert.equal(result.results.length,13);assert(batches.length>2);
  assert(batches.flat().every(item=>item.chinese.length===1000));
  const before=batches.length;
  assert.equal(await resolver.resolve([{...input[0],chinese:'字'.repeat(3000)}]),null);
  assert.equal(batches.length,before,'An oversized item must use the normal fallback, not a partial/truncated request');
});

test('duplicate and foreign response IDs cannot discard valid siblings or authorize a different batch', async () => {
  const input=drafts(22);let calls=0;
  const resolver=createLexiconResolver(settings,async(_url,options)=>{
    const {items}=JSON.parse(options.body);calls++;
    const value=reply(items);
    if(calls===1)value.results.push({...value.results[0]}, {id:'d20',status:'hit',row}, {id:'unknown',status:'hit',row});
    return{ok:true,json:async()=>value};
  });
  const result=await resolver.resolve(input),accepted=validatedResolutions(result,input);
  assert.equal(calls,3);assert.equal(accepted.size,21);
  assert.equal(accepted.has('d0'),false);assert.equal(accepted.has('d1'),true);assert.equal(accepted.has('d20'),true);
  assert.equal(result.results.filter(item=>item.id==='d20').length,1);
  const invalid={...result,results:result.results.map(item=>item.id==='d21'?{...item,row:{...row,key:'learned:wrong'}}:item)};
  assert.equal(validatedResolutions(invalid,input).has('d21'),false);
});

test('one timeout retains validated completed batches, bounds a hanging body and cannot start another batch', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const late=Promise.withResolvers();let calls=0,signal;
  const resolver=createLexiconResolver({...settings,timeoutMs:30},async(_url,options)=>{
    calls++;signal=options.signal;const {items}=JSON.parse(options.body);
    return{ok:true,json:()=>calls===1?reply(items):late.promise};
  });
  const work=resolver.resolve(drafts(31));
  await flush();assert.equal(calls,2);
  t.mock.timers.tick(30);const retained=await work;assert.equal(signal.aborted,true);
  assert.equal(retained.results.length,10);assert.equal(validatedResolutions(retained,drafts(31)).size,10);
  late.resolve(reply(drafts(10).map((item,i)=>({...item,id:`d${i+10}`}))));await flush();
  assert.equal(calls,2);
});

test('abort covers the entire queue and already-aborted signals start no request', async () => {
  const late=Promise.withResolvers(),controller=new AbortController();let calls=0,signal;
  const resolver=createLexiconResolver(settings,async(_url,options)=>{
    calls++;signal=options.signal;const {items}=JSON.parse(options.body);
    if(calls===1)return{ok:true,json:async()=>reply(items)};
    return late.promise;
  });
  const work=resolver.resolve(drafts(31),controller.signal),rejected=assert.rejects(work,{name:'AbortError'});
  await flush();assert.equal(calls,2);controller.abort();await rejected;assert.equal(signal.aborted,true);
  let bodyRead=false;late.resolve({ok:true,json(){bodyRead=true;return reply([]);}});await flush();
  assert.equal(calls,2);assert.equal(bodyRead,false);
  await assert.rejects(resolver.resolve(drafts(31),controller.signal),{name:'AbortError'});assert.equal(calls,2);
});

test('HTTP failure retains prior verified batches, while malformed batches and edition changes invalidate the round', async t => {
  for(const mode of ['http','format','edition','invalid-json'])await t.test(mode,async()=>{
    let calls=0;
    const resolver=createLexiconResolver(settings,async(_url,options)=>{
      calls++;const {items}=JSON.parse(options.body);
      if(calls===1)return{ok:true,json:async()=>reply(items)};
      return{ok:mode!=='http',json:async()=>{
        if(mode==='invalid-json')throw new SyntaxError('Invalid JSON fixture');
        return mode==='format'?{edition:'fixture',results:null}:reply(items,'changed');
      }};
    });
    const result=await resolver.resolve(drafts(31));
    if(mode==='http'){assert.equal(result.results.length,10);assert.equal(validatedResolutions(result,drafts(31)).size,10);}
    else assert.equal(result,null);
    assert.equal(calls,2);
  });
});

test('retained network-error rows pass existing gates without trusting a partial flag or promoting misses',async t=>{
  for(const mode of ['headers','body'])await t.test(mode,async()=>{
    const input=drafts(31);input[3].visible=false;input[4].confidence=.2;let calls=0;
    const resolver=createLexiconResolver(settings,async(_url,options)=>{
      const {items}=JSON.parse(options.body);calls++;
      if(calls===1){
        const value=reply(items);value.partial=true;
        value.results[0].row={...row,key:'learned:untrusted'};
        value.results[1].row={...row,reading:'つくえ'};
        value.results.push({...value.results[2]});
        value.results[5]={id:items[5].id,status:'miss'};
        value.results[6]={id:items[6].id,status:'ambiguous',candidates:[row]};
        return{ok:true,json:async()=>value};
      }
      if(mode==='headers')throw new TypeError('Fixture connection failed');
      return{ok:true,json:async()=>{throw new TypeError('Fixture body connection failed');}};
    });
    const result=await resolver.resolve(input);
    assert.deepEqual(result.results.map(item=>item.id),['d6','d7','d8','d9']);
    assert.equal('partial' in result,false);assert.equal(validatedResolutions(result,input).size,4);assert.equal(calls,2);
  });
});

test('network errors with no validated previous results still reject rather than fabricate a successful round',async()=>{
  let calls=0;
  const resolver=createLexiconResolver(settings,async(_url,options)=>{
    if(++calls===1){const {items}=JSON.parse(options.body);return{ok:true,json:async()=>({edition:'fixture',
      results:items.map(item=>({id:item.id,status:'miss'}))})};}
    throw new TypeError('Fixture network failure');
  });
  await assert.rejects(resolver.resolve(drafts(31)),/Fixture network failure/);assert.equal(calls,2);
});

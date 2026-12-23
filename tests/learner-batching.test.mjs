import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLearner } from '../modules/learner.js';

const flush=()=>new Promise(resolve=>setImmediate(resolve));
const cards=(count,offset=0)=>Array.from({length:count},(_,i)=>({dictionaryStatus:'ai',japanese:`物${offset+i}`,
  reading:`もの${offset+i}`,chinese:`物品${offset+i}`,partOfSpeech:'名词'}));
const settings={endpoint:'https://example.test/v1/learn',timeoutMs:1000};

test('learner reports every AI card in serial batches across concurrent reports without automatic duplicates',async()=>{
  const calls=[];let active=0,peak=0;
  const learner=createLearner(settings,async(_url,options)=>{
    active++;peak=Math.max(peak,active);assert.equal('timeout' in options,false);assert(options.signal);
    assert(Buffer.byteLength(options.body)<=8192);const {items}=JSON.parse(options.body);calls.push(items);
    await flush();active--;return{ok:true};
  });
  await Promise.all([learner.report(cards(27)),learner.report(cards(13,27))]);
  assert.deepEqual(calls.map(items=>items.length),[10,10,7,10,3]);assert.equal(peak,1);
  assert.equal(new Set(calls.flat().map(item=>item.japanese)).size,40);
  await learner.report(cards(40));assert.equal(calls.length,5);
  await learner.report([{...cards(1,50)[0],dictionaryStatus:'matched'}]);assert.equal(calls.length,5);
  learner.dispose();await learner.report(cards(1,51));assert.equal(calls.length,5);
});

test('learner timeout is shared by batches and queued reports; ignored abort cannot dispatch later items',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let now=0;t.mock.method(Date,'now',()=>now);
  const late=Promise.withResolvers();let calls=0,signal;
  const learner=createLearner({...settings,timeoutMs:30},async(_url,options)=>{
    calls++;signal=options.signal;return calls===1?{ok:true}:late.promise;
  });
  const first=learner.report(cards(31)),queued=learner.report(cards(10,31));await flush();assert.equal(calls,2);
  now=30;t.mock.timers.tick(30);await Promise.all([first,queued]);assert.equal(signal.aborted,true);
  late.resolve({ok:true});await flush();assert.equal(calls,2);
  await learner.report(cards(41));assert.equal(calls,2,'A late/failed write must not be counted again by implicit retry');
  learner.dispose();
});

test('learner cancel clears queued reports, aborts active transport and allows later new reports',async()=>{
  const late=Promise.withResolvers();let calls=0,signal;
  const learner=createLearner(settings,async(_url,options)=>{calls++;signal=options.signal;return calls===1?late.promise:{ok:true};});
  const first=learner.report(cards(21)),queued=learner.report(cards(12,21));await flush();assert.equal(calls,1);
  learner.cancel();await Promise.all([first,queued]);assert.equal(signal.aborted,true);
  late.resolve({ok:true});await flush();assert.equal(calls,1);
  await learner.report(cards(1,40));assert.equal(calls,2);
  learner.dispose();
});

test('learner respects UTF-8 request size and stops a failed batch without automatic retries',async()=>{
  const calls=[];
  const learner=createLearner(settings,async(_url,options)=>{
    assert(Buffer.byteLength(options.body)<=8192);calls.push(JSON.parse(options.body));return{ok:false};
  });
  await learner.report(cards(25));await learner.report(cards(25));assert.equal(calls.length,1);
  learner.dispose();
});

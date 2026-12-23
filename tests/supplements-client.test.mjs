import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSupplements, supplementCard, supplementItem, validSupplement } from '../modules/supplements.js';
import { pronunciationKey } from '../modules/preparation.js';
import { createServices } from '../modules/services.js';

const card = { id: 'detected-0', japanese: 'テストボックス', reading: 'てすとぼっくす', chinese: '测试盒',
  meaning: 'test box', objectDescription: '装物品的测试盒', lookupNames: [], dictionaryStatus: 'ai' };
const id = 'a'.repeat(64);
const record = { ...card, id: `ai:${id}`, source: 'ai', contentVersion: 1,
  audioPath: `/v1/supplements/${id}/audio`, audioSource: 'verified-tts', validationVersion: 1 };
const settings = { endpoint: 'https://example.test/v1/supplements', timeoutMs: 1000 };
const audioHeaders = { 'Content-Type':'audio/wav', 'X-Supplement-Id':record.id,
  'X-Supplement-Version':'1', 'X-Speech-Validation':String(record.validationVersion) };
function wav() {
  const bytes = new Uint8Array(44 + 6400); const view = new DataView(bytes.buffer);
  for (const [offset, value] of [[0,'RIFF'],[8,'WAVE'],[12,'fmt '],[36,'data']]) {
    for (let i=0;i<value.length;i++) bytes[offset+i]=value.charCodeAt(i);
  }
  view.setUint32(4,bytes.length-8,true); view.setUint32(16,16,true); view.setUint16(20,1,true);
  view.setUint16(22,1,true); view.setUint32(24,16000,true); view.setUint32(28,32000,true);
  view.setUint16(32,2,true); view.setUint16(34,16,true); view.setUint32(40,6400,true);
  return bytes;
}
test('supplement identity cannot promote AI content into a dictionary match or accept another sense', () => {
  assert(validSupplement(record, supplementItem(card)));
  for (const change of [{ source:'dictionary' },{ id:'123:0:0' },{ contentVersion:2 },
    { reading:'はこ' },{ meaning:'box office' },{ chinese:'售票处' },{ audioPath:'https://evil.test/audio.wav' }]) {
    assert.equal(validSupplement({...record,...change},supplementItem(card)),false);
  }
  const saved = supplementCard(record,card);
  assert.equal(saved.dictionaryStatus,'ai'); assert.equal(saved.dictionaryCandidate,'');
  assert.equal(saved.supplementKey,`ai:${id}`);
  assert.notEqual(pronunciationKey(card),pronunciationKey({...card,meaning:'box office'}));
  assert.equal(supplementItem({...card,objectDescription:''}),null);
  assert(validSupplement({...record,lookupNames:['てすとボックス']},supplementItem({...card,japanese:'てすとボックス'})),
    'a recorded exact alias may reuse the canonical record even when the new input has no aliases');
  assert.equal(validSupplement(record,supplementItem({...card,japanese:'てすとボックス',lookupNames:[card.japanese]})),false,
    'a new claimed alias is not proof that it belongs to the saved record');
});
test('supplement lookup retains all cards while batching at ten', async () => {
  const requests=[];
  const service=createSupplements(settings,async (url,opts)=> {
    const body=JSON.parse(opts.body); requests.push(body);
    return Response.json({apiVersion:1,contentVersion:1,results:body.items.map(item=>({id:item.id,status:'hit',record}))});
  });
  const results=await service.lookup(Array.from({length:120},(_,i)=>({...card,id:`item-${i}`})));
  assert.equal(results.size,120); assert.equal(requests.length,12);
  assert(requests.every(r=>r.items.length<=10));
});
test('supplement prepare gets metadata and same-origin checked audio without direct TTS or writing a JMdict key',async()=>{
  const requests=[];
  const service=createSupplements(settings,async(url,opts)=>{
    requests.push({url,opts});
    return opts.method==='POST' ? Response.json({apiVersion:1,contentVersion:1,status:'ready',record})
      : new Response(wav(),{headers:audioHeaders});
  });
  const bytes=await service.prepare(card);
  assert(bytes.byteLength>44); assert.equal(requests.length,2);
  assert.equal(requests[1].url,`https://example.test/v1/supplements/${id}/audio`);
  assert.equal(JSON.parse(requests[0].opts.body).item.objectDescription,card.objectDescription);
  assert.equal(card.supplementKey,undefined,'preparing audio must not mutate a queued card identity');
});
test('formal conflicts, failed audio and cancelled metadata never authorize playback',async()=>{
  const blocked=createSupplements(settings,async()=>new Response('{}',{status:409}));
  await assert.rejects(blocked.prepare(card),e=>e.code==='WORD_MISMATCH');
  const corrupt=createSupplements(settings,async(url,opts)=>opts.method==='POST'
    ? Response.json({apiVersion:1,contentVersion:1,status:'ready',record})
    : new Response('invalid',{headers:audioHeaders}));
  await assert.rejects(corrupt.prepare(card));
  let started, finish; const ready=new Promise(resolve=>{started=resolve});
  const late=createSupplements(settings,async()=>{started();return new Promise(resolve=>{finish=resolve})});
  const controller=new AbortController(); const work=late.prepare(card,controller.signal);
  await ready;controller.abort();await assert.rejects(work,e=>e.name==='AbortError');
  finish(Response.json({apiVersion:1,contentVersion:1,status:'ready',record}));
});

test('actual service sends only verified AI cards to persistent supplements and reuses session audio', async t => {
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    calls.push({url,opts});
    assert(String(url).startsWith(settings.endpoint));
    return opts.method==='POST' ? Response.json({apiVersion:1,contentVersion:1,status:'ready',record})
      : new Response(wav(),{headers:audioHeaders});
  });
  const service=createServices({supplementEndpoint:settings.endpoint, audioEndpoint:'https://example.test/v1/audio',
    speechProvider:'server',speechEndpoint:'https://example.test/v1/speech',wordPreparationTimeoutMs:1000});
  t.after(()=>service.dispose());
  const bytes=await service.prepareAudio(card);
  assert(service.isAudioReady(card));
  assert.equal(await service.prepareAudio({...card}),bytes);
  assert.equal(calls.length,2,'replaying the same word must not prepare or download again');
  await assert.rejects(service.prepareAudio({...card,chinese:'不同释义'}),e=>e.code==='WORD_MISMATCH');
  assert.equal(calls.length,3,'a changed Chinese meaning must be checked instead of reusing the previous AI audio identity');
  await assert.rejects(service.prepareAudio({...card,dictionaryStatus:'uncertain'}));
  assert.equal(calls.length,3,'unconfirmed cards cannot request a supplement or speech');
});

test('dictionary network errors cannot become a persisted AI supplement', async t => {
  const previous=Object.getOwnPropertyDescriptor(globalThis,'LanguageModel');
  globalThis.LanguageModel={availability:async()=>'available',create:async()=>({
    prompt:async()=>JSON.stringify({objects:[{...card,visible:true,confidence:.98,x:.5}]}),destroy(){}
  })};
  t.after(()=>{ if(previous)Object.defineProperty(globalThis,'LanguageModel',previous);else delete globalThis.LanguageModel; });
  t.mock.method(globalThis,'fetch',async()=>{throw Error('No supplement request expected')});
  const service=createServices({supplementEndpoint:settings.endpoint,modelTimeoutMs:1000,
    dictionary:{info:{edition:'test'},lookup:async()=>{throw Object.assign(Error('词典连接失败'),{name:'DictionaryUnavailable'})},stats:()=>({})}},
    {arrayBufferToBase64:bytes=>Buffer.from(bytes).toString('base64')});
  t.after(()=>service.dispose());
  const cards=await service.identify(new Blob(['fixture']));
  assert.equal(cards[0].dictionaryStatus,'uncertain');
  assert.equal(cards[0].verificationIssue,'dictionary-network');
  await assert.rejects(service.prepareAudio(cards[0]));
});

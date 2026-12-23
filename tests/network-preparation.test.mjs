import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLexiconResolver } from '../modules/lexicon-resolve.js';
import { createServices, Cancelled } from '../modules/services.js';
import { prepareScene } from '../modules/preparation.js';
import { pcmWav } from './wav-fixture.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
const drafts = [{ id:'book', japanese:'本', reading:'ほん', chinese:'书', meaning:'book' }];
const card = (id, japanese, reading) => ({ id, japanese, reading, dictionaryStatus:'matched' });
const book = card('book','本','ほん');
const serverSettings = { speechProvider:'server', speechEndpoint:'https://example.test/v1/speech',
  audioEndpoint:'https://example.test/v1/audio', staticAudioTimeoutMs:1000 };
const audio = value => pcmWav(Array(24000).fill(value));

test('resolver bounds header wait and aborts its request even when the bridge ignores cancellation', async (t) => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const late = Promise.withResolvers(); let signal;
  const resolver = createLexiconResolver({ endpoint:'https://example.test/v1/resolve', timeoutMs:20 }, (_url, options) => {
    signal = options.signal; return late.promise;
  });
  const work = resolver.resolve(drafts);
  const rejected = assert.rejects(work, /词条判定超时/);
  await flush();
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(20); await rejected;
  assert.equal(signal.aborted, true);
  let lateBodyRead = false;
  late.resolve({ ok:true, json() { lateBodyRead = true; return { edition:'test', results:[] }; } }); await flush();
  assert.equal(lateBodyRead, false, 'An ignored abort must not start reading a late response body');
});

test('resolver timeout covers a stalled response body as well as headers', async (t) => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  let signal, bodyStarted = false;
  const resolver = createLexiconResolver({ endpoint:'https://example.test/v1/resolve', timeoutMs:20 }, async (_url, options) => {
    signal = options.signal;
    return { ok:true, json() { bodyStarted = true; return new Promise(() => {}); } };
  });
  const work = resolver.resolve(drafts); const rejected = assert.rejects(work, /词条判定超时/);
  await flush(); assert.equal(bodyStarted, true);
  t.mock.timers.tick(20); await rejected; assert.equal(signal.aborted, true);
});

test('resolver propagates external cancellation and an already-aborted signal starts no request', async () => {
  let calls = 0, signal;
  const resolver = createLexiconResolver({ endpoint:'https://example.test/v1/resolve', timeoutMs:1000 }, (_url, options) => {
    calls++; signal = options.signal; return new Promise(() => {});
  });
  const controller = new AbortController();
  const work = resolver.resolve(drafts, controller.signal); const rejected = assert.rejects(work, { name:'AbortError' });
  await flush(); controller.abort(); await rejected;
  assert.equal(signal.aborted, true);
  await assert.rejects(resolver.resolve(drafts, controller.signal), { name:'AbortError' });
  assert.equal(calls, 1);
});

function identifyHarness(t, resolverResponse, timeout = 1000) {
  const previous = globalThis.LanguageModel;
  let prompts = 0, lookups = 0;
  globalThis.LanguageModel = {
    availability:async()=> 'available', create:async()=>({
      prompt:async()=>{ prompts++; return JSON.stringify({ objects:[{...drafts[0],visible:true,confidence:0.98,x:0.5,lookupNames:[]}] }); },
      destroy() {},
    }),
  };
  t.after(()=>{ globalThis.LanguageModel = previous; });
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(String(url),'https://example.test/v1/resolve');
    return resolverResponse(options);
  });
  const service = createServices({
    dictionary:{info:{edition:'test'},lookup:async()=>{lookups++;return [];},stats:()=>({}),cancel(){},clear(){}},
    lexiconEndpoint:'https://example.test/v1/resolve', modelTimeoutMs:1000, verificationTimeoutMs:1000, resolveTimeoutMs:timeout,
  }, {arrayBufferToBase64:bytes=>Buffer.from(bytes).toString('base64')});
  t.after(()=>service.dispose());
  return {service,counts:()=>({prompts,lookups})};
}

test('cancelRecognition aborts in-flight resolve and cannot start fallback or publish late rows', async (t) => {
  const started = Promise.withResolvers(), late = Promise.withResolvers(); let signal;
  const h = identifyHarness(t, options=>{signal=options.signal;started.resolve();return late.promise;});
  const frames = [];
  const work = h.service.identify(new Blob(['photo']),undefined,cards=>frames.push(cards));
  const rejected = assert.rejects(work,error=>error instanceof Cancelled);
  await started.promise; const count = frames.length;
  h.service.cancelRecognition(); await rejected;
  assert.equal(signal.aborted,true);
  assert.deepEqual(h.counts(),{prompts:1,lookups:0});
  late.resolve(Response.json({edition:'test',results:[]}));await flush();
  assert.equal(frames.length,count);
  assert.deepEqual(h.counts(),{prompts:1,lookups:0});
});

test('resolve timeout still enters existing dictionary fallback instead of cancelling a valid scene', async (t) => {
  t.mock.timers.enable({apis:['setTimeout']});
  const started = Promise.withResolvers();let signal;
  const h = identifyHarness(t, options=>{signal=options.signal;started.resolve();return new Promise(()=>{});},20);
  const work = h.service.identify(new Blob(['photo']));
  await started.promise;t.mock.timers.tick(20);
  const cards = await work;
  assert.equal(signal.aborted,true);
  assert.equal(cards.length,1);
  assert(h.counts().lookups>0,'Timeout must preserve the existing dictionary/model fallback path');
});

test('static native audio keeps priority over a bundled fallback and completed cache remains local', async (t) => {
  let requests=0,bundleReads=0;
  const native=audio(9),fallback=audio(1);
  t.mock.method(globalThis,'fetch',async(url)=>{
    assert(String(url).startsWith('https://example.test/v1/audio?'));requests++;
    return new Response(native);
  });
  const service=createServices({...serverSettings,pronunciationClips:{'ほん':{async arrayBuffer(){bundleReads++;return fallback;}}}});
  t.after(()=>service.dispose());
  assert.equal(service.canPrepareLocally(book),false,'A static-first request belongs in the network queue');
  const bytes=await service.prepareAudio(book);
  assert.deepEqual(bytes,new Uint8Array(native));assert.equal(bundleReads,0);
  assert.equal(service.canPrepareLocally(book),true);
  await service.prepareAudio(book);assert.equal(requests,1);
});

test('bundled fallback with a static endpoint respects the scene network concurrency limit', async (t) => {
  const cards=[book,card('desk','机','つくえ'),card('wall','壁','かべ')];
  let active=0,peak=0;const requests=[];
  t.mock.method(globalThis,'fetch',(url)=>{
    assert(String(url).startsWith('https://example.test/v1/audio?'));
    const response=Promise.withResolvers();active++;peak=Math.max(peak,active);
    requests.push(()=>{active--;response.resolve(new Response('',{status:404}));});
    return response.promise;
  });
  const service=createServices({...serverSettings,pronunciationClips:Object.fromEntries(cards.map(c=>[c.reading,audio(1)]))});
  t.after(()=>service.dispose());
  const work=prepareScene({identify:async()=>cards,prepareAudio:service.prepareAudio,isAudioReady:service.isAudioReady,
    canPrepareLocally:service.canPrepareLocally,concurrency:2,itemTimeoutMs:1000,timeoutMs:1500});
  await flush();assert.equal(requests.length,2);
  requests[0]();await flush();await flush();assert.equal(requests.length,3);
  requests[1]();requests[2]();
  assert.equal((await work).filter(c=>c.loadState==='ready').length,3);
  assert.equal(peak,2);
});

test('a bundled clip without a static endpoint still prepares locally without any network request', async (t) => {
  t.mock.method(globalThis,'fetch',()=>{throw Error('Bundled audio must not request network');});
  const service=createServices({...serverSettings,audioEndpoint:'',pronunciationClips:{'ほん':audio(1)}});
  t.after(()=>service.dispose());
  assert.equal(service.canPrepareLocally(book),true);
  await service.prepareAudio(book);assert.equal(service.isAudioReady(book),true);
});

test('120 cards preload the first 20 clips and on-demand tail playback respects the LRU budget', async (t) => {
  const cards=Array.from({length:120},(_,i)=>card(`object-${i}`,`物${i}`,'もの'));
  let requests=0;
  t.mock.method(globalThis,'fetch',async(url)=>{
    assert(String(url).startsWith('https://example.test/v1/audio?'));
    requests++;
    return new Response(audio(1));
  });
  const service=createServices(serverSettings);
  t.after(()=>service.dispose());
  const result=await prepareScene({identify:async()=>cards,prepareAudio:service.prepareAudio,
    isAudioReady:service.isAudioReady,canPrepareLocally:service.canPrepareLocally,
    concurrency:2,itemTimeoutMs:1000,timeoutMs:3000});
  assert.equal(result.length,120);
  assert.deepEqual(result.map(c=>c.id),cards.map(c=>c.id));
  assert.equal(requests,20);
  assert.equal(result.filter(c=>c.loadState==='ready').length,20);
  assert(result.slice(0,20).every(c=>c.loadState==='ready'));
  assert(result.slice(20).every(c=>c.loadIssue==='deferred' && c.loadError.includes('尚未准备')));
  await service.prepareAudio(cards[0]);
  assert.equal(requests,20,'Touching a resident clip must not fetch again');
  await service.prepareAudio(cards[119]);
  assert.equal(requests,21,'Only the selected tail card is fetched');
  assert.equal(service.isAudioReady(cards[119]),true);
  assert.equal(service.isAudioReady(cards[0]),true);
  assert.equal(service.isAudioReady(cards[1]),false,'The oldest untouched clip is evicted');
  assert.equal(cards.filter(service.isAudioReady).length,20);
});

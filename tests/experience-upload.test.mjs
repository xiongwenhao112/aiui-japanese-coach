import test from 'node:test';
import assert from 'node:assert/strict';
import { createExperienceUpload } from '../modules/experience-upload.js';
import { createServices } from '../modules/services.js';
import { createExperienceMetrics } from '../modules/experience-metrics.js';
import { parseExperienceBatch } from '../speech-service/verified-metrics.mjs';

const tick = () => new Promise((done) => setTimeout(done, 0));
const start = { schema: 1, traceId: 'abc-1', event: 'start', elapsedMs: 0 };
const finish = { ...start, event: 'finish', elapsedMs: 1000, total: 5, ready: 4, failed: 1, outcome: 'partial' };
test('telemetry waits until finish, strips content and deduplicates phases', async () => {
  const calls = [];
  const client = createExperienceUpload({ endpoint: 'https://example.test/v1/experience', appVersion: '0.8.0' },
    async (_url, options) => calls.push(JSON.parse(options.body)));
  client.record({ ...start, photo: 'secret', word: 'private' });
  for (let i = 0; i < 20; i++) client.record({ ...start, event: 'phase', phase: 'verifying', elapsedMs: i });
  await tick(); assert.equal(calls.length, 0);
  client.record(finish); await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].events.length, 3);
  assert.ok(!JSON.stringify(calls).includes('secret'));
  assert.equal(calls[0].events[2].outcome, 'partial');
  client.dispose();
});
test('disabled or disposed telemetry never sends and failures never affect caller', async () => {
  const disabled = createExperienceUpload({}, () => assert.fail('disabled'));
  disabled.record(finish);
  const client = createExperienceUpload({ endpoint: 'https://example.test/v1/experience' }, async () => { throw new Error('offline'); });
  assert.doesNotThrow(() => client.record(finish));
  await tick(); client.dispose(); client.record(finish);
});

test('optional app token goes only in the HTTPS request header, not the event batch', async () => {
  let captured;
  const client=createExperienceUpload({endpoint:'https://example.test/v1/experience',appVersion:'0.8.0',token:'unit-test-token'},async (_url,options)=>{captured=options;});
  client.record(start);client.record(finish);await tick();
  assert.equal(captured.headers['X-Study-Token'],'unit-test-token');
  assert.ok(!captured.body.includes('unit-test-token'));
  assert.ok(!Object.hasOwn(JSON.parse(captured.body),'token'));
  client.dispose();
});


test('service wiring preserves its optional app token on a capture-failure telemetry request', async () => {
  const calls=[];
  const services=createServices({speechProvider:'host',metricsEndpoint:'https://example.test/v1/experience',speechToken:'unit-test-app-token',appVersion:'0.8.0',onExperienceMetric(){}},{
    media:{createCameraContext:()=>({takePhoto:async()=>{throw Error('fixture camera unavailable');}})},
    request(options){calls.push(options);options.success({statusCode:202,data:'{}',header:{}});return{abort(){}};},
  });
  await assert.rejects(services.capture(), { code: 'CAMERA_CAPTURE', reason: 'capture-failed',
    message: '未能获取照片，请轻触重试。' });await tick();
  assert.equal(calls.length,1);assert.equal(calls[0].header['X-Study-Token'],'unit-test-app-token');
  const body=JSON.parse(calls[0].data);assert.equal(body.events.at(-1).outcome,'error');
  assert.ok(!JSON.stringify(body).includes('unit-test-app-token'));services.dispose();
});

test('a lesson beyond ten cards uploads one bounded batch with actual counts and complete classification', async () => {
  const calls=[];
  const client=createExperienceUpload({endpoint:'https://example.test/v1/experience',appVersion:'0.8.0'},async(_url,options)=>{
    assert(Buffer.byteLength(options.body)<=2048);calls.push(JSON.parse(options.body));
  });
  const metrics=createExperienceMetrics(event=>client.record(event),()=>0);
  for(const phase of ['capturing','recognizing','verifying','repairing','preparing'])metrics.phase(phase);
  const cards=Array.from({length:47},(_,i)=>i<21?{loadState:'ready',japanese:'private'}
    :{loadState:'failed',loadIssue:i<33?'word-deferred':'audio',photo:'private'});
  metrics.cards(cards);metrics.finish(cards,'partial');await tick();
  assert.equal(calls.length,1);assert.equal(calls[0].events.length,8);
  const parsed=parseExperienceBatch(calls[0]);assert(parsed);
  assert.deepEqual({...parsed.at(-1),traceId:'omitted'}, {schema:1,traceId:'omitted',event:'finish',elapsedMs:0,
    outcome:'partial',total:47,ready:21,failed:26,wordDeferred:12,wordFailed:0,audioDeferred:0,audioFailed:14,appVersion:'0.8.0'});
  assert.doesNotMatch(JSON.stringify(calls),/private|japanese|photo/);client.dispose();
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { recordModelAttempt } from '../tools/model-attempt.mjs';

test('model request attempts include successes, HTTP errors, timeout and invalid responses with elapsed time', async () => {
  const attempts=[]; let time=100;
  assert.equal(await recordModelAttempt(attempts,async (record)=>{time+=500;record.httpStatus=200;record.usage={promptTokens:5};return 'content';},()=>time),'content');
  for(const error of [new Error('VISION_HTTP_429'),Object.assign(new Error('private network detail'),{name:'AbortError'}),new Error('VISION_RESPONSE_FORMAT')]){
    await assert.rejects(recordModelAttempt(attempts,async (record)=>{time+=123;if(error.message==='VISION_HTTP_429')record.httpStatus=429;throw error;},()=>time),error);
  }
  assert.equal(attempts.length,4);
  assert.deepEqual(attempts.map((row)=>row.status),['success','error','error','error']);
  assert.deepEqual(attempts.map((row)=>row.elapsedMs),[500,123,123,123]);
  assert.deepEqual(attempts.slice(1).map((row)=>row.error),['VISION_HTTP_429','TIMEOUT_OR_CANCELLED','VISION_RESPONSE_FORMAT']);
  assert.equal(attempts[1].httpStatus,429);assert.ok(!JSON.stringify(attempts).includes('private network detail'));
});

test('late model completion stays attached to its own run and cannot leak arbitrary error text', async () => {
  const first=[],second=[];let resolve;
  let current=first;
  const pending=recordModelAttempt(current,()=>new Promise((done)=>{resolve=done;}));
  assert.equal(first[0].status,'pending'); current=second;
  resolve('late result');assert.equal(await pending,'late result');assert.equal(second.length,0);assert.equal(first[0].status,'success');
  await assert.rejects(recordModelAttempt(second,async()=>{throw Error('https://private.invalid/?token=private');}));
  assert.equal(second[0].error,'MODEL_REQUEST_FAILED');assert.ok(!JSON.stringify(second).includes('private'));
});

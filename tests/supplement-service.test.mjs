import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSupplementService } from '../lexicon-service/supplements.mjs';
import { createVerifiedSpeechServer } from '../speech-service/verified-server.mjs';
import { SPEECH_VALIDATION_VERSION } from '../modules/speech-validation.js';
import { pcmWav } from './wav-fixture.mjs';
import { createSupplements } from '../modules/supplements.js';

const audio = () => pcmWav(Array(6000).fill(1000));
const item = (extra = {}) => ({ id: 'object-1', japanese: 'フワポッド', reading: 'ふわぽっど',
  chinese: '软绵收纳座', meaning: 'soft storage pod', objectDescription: 'A small soft pod holding household objects.',
  lookupNames: ['ふわポッド'], ...extra });
const verified = () => new Response(audio(), { headers: { 'X-Speech-Validation': String(SPEECH_VALIDATION_VERSION) } });
async function temporary(t) {
  const folder = await mkdtemp(join(tmpdir(), 'aiui-supplements-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}
async function serve(t, directory, dependencies = {}, settings = {}) {
  const service = await openSupplementService({ directory, ...settings }, { formalConflict: () => false,
    request: async () => verified(), ...dependencies });
  const server = createServer((req, res) => { void service.handle(req, res); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  let closed = false;
  const close = async () => {
    if (closed) return; closed = true;
    service.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  };
  t.after(close);
  const post = body => fetch(`${base}/v1/supplements`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(3000) });
  return { service, base, close, post,
    lookup: values => post({ apiVersion: 1, action: 'lookup', items: values }),
    prepare: value => post({ apiVersion: 1, action: 'prepare', item: value }) };
}

test('supplements use the real verified-speech HTTP pipeline, persist audio atomically, and reuse after restart', async t => {
  const folder = await temporary(t);
  const calls = { tts: 0, asr: 0, download: 0 }; let transcript;
  const speech = await createVerifiedSpeechServer({ apiKey: 'fixture', cacheDirectory: join(folder, 'speech'), requestIntervalMs: 0 }, {
    request: async (url, init) => {
      if (url.endsWith('/chat/completions')) { calls.asr++; return Response.json({ choices: [{ message: { content: transcript } }] }); }
      if (init.method === 'POST') { calls.tts++; transcript = JSON.parse(init.body).input.text;
        return Response.json({ output: { audio: { url: 'https://fixture.oss-cn-beijing.aliyuncs.com/word.wav' } } }); }
      calls.download++; return new Response(audio());
    }, logger: () => {},
  });
  speech.listen(0, '127.0.0.1'); await once(speech, 'listening');
  t.after(async () => { speech.stopPreparation(); speech.closeAllConnections(); await new Promise(resolve => speech.close(resolve)); });
  const directory = join(folder, 'supplements');
  const first = await serve(t, directory, {}, { speechUrl: `http://127.0.0.1:${speech.address().port}/v1/speech` });
  // Use actual loopback fetch, not the default test verified-audio transport.
  await first.close();
  const live = await serve(t, directory, { request: fetch }, { speechUrl: `http://127.0.0.1:${speech.address().port}/v1/speech` });
  assert.equal((await (await live.lookup([item()])).json()).results[0].status, 'miss');
  const preparedResponse = await live.prepare(item()); assert.equal(preparedResponse.status, 200);
  const prepared = await preparedResponse.json();
  assert.equal(prepared.status, 'ready'); assert.equal(prepared.record.source, 'ai');
  assert.match(prepared.record.id, /^ai:[a-f0-9]{64}$/);
  assert.equal(prepared.record.audioSource, 'verified-tts');
  assert.deepEqual(calls, { tts: 1, asr: 1, download: 1 });
  const response = await fetch(live.base + prepared.record.audioPath);
  assert.equal(response.headers.get('x-supplement-id'), prepared.record.id);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), audio());
  assert.equal((await readdir(directory)).filter(name => name.endsWith('.tmp')).length, 0);
  await live.close();
  const restarted = await serve(t, directory, { request: async () => { throw Error('must not synthesize'); } });
  const lookup = await (await restarted.lookup([item({ japanese: 'ふわポッド' })])).json();
  assert.equal(lookup.results[0].status, 'hit');
  assert.deepEqual(lookup.results[0].record, prepared.record);
  assert.deepEqual((await (await restarted.prepare(item())).json()).record, prepared.record);
  assert.deepEqual(calls, { tts: 1, asr: 1, download: 1 });
});

test('simultaneous identical preparations share one checked audio job and one stored record', async t => {
  let calls = 0;
  const api = await serve(t, await temporary(t), { request: async () => {
    calls++; await new Promise(resolve => setTimeout(resolve, 30)); return verified();
  } });
  const responses = await Promise.all(Array.from({ length: 8 }, () => api.prepare(item())));
  assert.ok(responses.every(response => response.status === 200));
  const bodies = await Promise.all(responses.map(response => response.json()));
  assert.equal(new Set(bodies.map(body => body.record.id)).size, 1);
  assert.equal(calls, 1); assert.equal(api.service.stats().entries, 1);
});

test('actual client prepare reuses a stored backend alias without requiring the input to repeat its canonical name', async t => {
  let upstreamCalls = 0;
  const api = await serve(t, await temporary(t), { request: async () => { upstreamCalls++; return verified(); } });
  const firstResponse = await api.prepare(item()); assert.equal(firstResponse.status, 200);
  const canonical = (await firstResponse.json()).record;
  const requests = [];
  const client = createSupplements({ endpoint: 'https://supplements.test/v1/supplements', timeoutMs: 1000 },
    (url, options) => {
      const target = new URL(url); assert.equal(target.origin, 'https://supplements.test');
      requests.push({ path: target.pathname, method: options.method });
      return fetch(api.base + target.pathname, options);
    });
  t.after(() => client.cancel());
  const aliasCard = { ...item(), japanese: canonical.lookupNames[0], lookupNames: [], dictionaryStatus: 'ai' };
  const bytes = await client.prepare(aliasCard);
  assert.deepEqual(Buffer.from(bytes), audio());
  assert.deepEqual(requests, [
    { path: '/v1/supplements', method: 'POST' },
    { path: canonical.audioPath, method: 'GET' },
  ]);
  assert.equal(upstreamCalls, 1, 'only the first canonical request prepares audio; alias reuses it');
  assert.equal(api.service.stats().entries, 1, 'alias must not create another lexical identity');
});

test('formal candidates, unknown dictionary state and failed lookup cannot create AI records', async t => {
  for (const state of [true, undefined, 'unknown', Error('offline')]) {
    let calls = 0;
    const api = await serve(t, await temporary(t), { formalConflict: () => { if (state instanceof Error) throw state; return state; },
      request: async () => { calls++; return verified(); } });
    const response = await api.prepare(item());
    assert.equal(response.status, state === true ? 409 : 503);
    assert.equal(api.service.stats().entries, 0); assert.equal(calls, 0);
  }
});

test('new dictionary inclusion blocks existing supplement lookup and audio without promoting it', async t => {
  let formal = false;
  const api = await serve(t, await temporary(t), { formalConflict: () => formal });
  const record = (await (await api.prepare(item())).json()).record;
  formal = true;
  const lookup = await (await api.lookup([item()])).json();
  assert.equal(lookup.results[0].status, 'blocked'); assert.equal(lookup.results[0].reason, 'formal-conflict');
  assert.equal((await fetch(api.base + record.audioPath)).status, 409);
  assert.equal(api.service.stats().entries, 1);
});

test('same-name reading or meaning conflicts are blocked and aliases never broaden across senses', async t => {
  let calls = 0;
  const api = await serve(t, await temporary(t), { request: async () => { calls++; return verified(); } });
  assert.equal((await api.prepare(item())).status, 200);
  for (const change of [{ japanese: 'ふわ座', reading: 'ふわぽーど', lookupNames: ['ふわポッド'] }, { meaning: 'decorative flower' }, { chinese: '柔软玩具' },
    { japanese: '別の物', lookupNames: ['ふわポッド'], meaning: 'different object' }]) {
    const result = await (await api.lookup([item(change)])).json();
    assert.equal(result.results[0].status, 'blocked');
    assert.equal((await api.prepare(item(change))).status, 409);
  }
  assert.equal(calls, 1); assert.equal(api.service.stats().entries, 1);
  const unrelated = await (await api.lookup([item({ japanese: '別の物', lookupNames: [] })])).json();
  assert.equal(unrelated.results[0].status, 'miss', 'same meaning/read alone is not identity');
});

test('invalid input and request bounds are explicit; no truncation or unbounded arrays', async t => {
  const api = await serve(t, await temporary(t));
  const invalid = [item({ reading: '' }), item({ meaning: '' }), item({ objectDescription: '' }),
    item({ lookupNames: Array(3).fill('別名') }), item({ japanese: 'x'.repeat(41) }), item({ source: 'matched' }),
    item({ japanese: 'Latin-only' }), item({ reading: 'ふわぽーど' }), item({ chinese: '字'.repeat(41) }),
    item({ objectDescription: 'x'.repeat(161) })];
  for (const value of invalid) {
    assert.equal((await api.prepare(value)).status, 400);
    assert.equal((await (await api.lookup([value])).json()).results[0].reason, 'invalid-input');
  }
  assert.equal((await api.lookup(Array.from({ length: 11 }, (_, i) => item({ id: String(i) })))).status, 400);
  assert.equal((await api.lookup([item(), item()])).status, 400);
  assert.equal((await api.post({ apiVersion: 1, action: 'prepare', item: item({ objectDescription: 'x'.repeat(17000) }) })).status, 413);
  assert.equal(api.service.stats().entries, 0);
});

test('static sources preserve their actual provenance and require valid duration before reuse', async t => {
  for (const source of ['native', 'prebuilt']) {
    const api = await serve(t, await temporary(t), { staticAudio: async () => ({ source, bytes: audio() }),
      request: async () => { throw Error('must not synthesize'); } });
    const response = await api.prepare(item()); assert.equal(response.status, 200);
    assert.equal((await response.json()).record.audioSource, source);
  }
  let calls = 0;
  const invalid = await serve(t, await temporary(t), { staticAudio: async () => ({ source: 'prebuilt', bytes: pcmWav() }),
    request: async () => { calls++; return verified(); } });
  assert.equal((await (await invalid.prepare(item())).json()).record.audioSource, 'verified-tts');
  assert.equal(calls, 1);
});

test('bad synthesis or missing validation never commits; a later explicit retry can recover', async t => {
  const directory = await temporary(t); let valid = false;
  const api = await serve(t, directory, { request: async () => valid ? verified() : new Response(audio()) });
  assert.equal((await api.prepare(item())).status, 502);
  assert.equal(api.service.stats().entries, 0); assert.deepEqual(await readdir(directory), []);
  valid = true; assert.equal((await api.prepare(item())).status, 200);
  const [filename] = (await readdir(directory)).filter(name => name.endsWith('.json'));
  const saved = JSON.parse(await readFile(join(directory, filename), 'utf8'));
  await writeFile(join(directory, filename), JSON.stringify({ ...saved, checksum: '0'.repeat(64) }));
  assert.equal((await (await api.lookup([item()])).json()).results[0].status, 'miss');
  assert.equal((await api.prepare(item())).status, 200);
});

test('hard deadline settles a hanging audio request and a late response cannot commit', async t => {
  let finish;
  const api = await serve(t, await temporary(t), { request: () => new Promise(resolve => { finish = resolve; }) },
    { jobTimeoutMs: 30 });
  assert.equal((await api.prepare(item())).status, 504);
  finish(verified());
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(api.service.stats().entries, 0);
});

test('disk capacity is bounded and cannot evict or overwrite an existing lexical identity', async t => {
  const api = await serve(t, await temporary(t), {}, { maxEntries: 1 });
  assert.equal((await api.prepare(item())).status, 200);
  const second = item({ japanese: 'フワベース', reading: 'ふわべーす', chinese: '软绵底座', meaning: 'soft base', lookupNames: [] });
  assert.equal((await api.prepare(second)).status, 507);
  assert.equal((await (await api.lookup([item()])).json()).results[0].status, 'hit');
  assert.equal(api.service.stats().entries, 1);
});

test('speech upstream is fixed loopback and cannot become a client-controlled remote fetch', async t => {
  for (const speechUrl of ['https://example.com/v1/speech', 'http://localhost/v1/speech',
    'http://127.0.0.1/private', 'http://user@127.0.0.1/v1/speech']) {
    await assert.rejects(openSupplementService({ directory: await temporary(t), speechUrl }, { formalConflict: () => false }), /loopback/);
  }
});

test('production lexicon routes enforce legal spelling conflicts but allow a distinct homophone with prebuilt audio', async t => {
  const folder = await temporary(t), data = join(folder, 'lexicon.jsonl');
  const row = (key, japanese, reading, glossEn, spellings) => ({ key, japanese, reading, glossEn, spellings,
    glossZh: '夹具释义', pos: ['n'], posZh: '名词', romaji: '', audio: '', common: false });
  await writeFile(data, [row('2000001:0:0', 'メガネ', 'めがね', 'eyeglasses', ['メガネ', '眼鏡']),
    row('2000002:0:0', '柔座', item().reading, 'soft cushion', ['柔座'])].map(value => JSON.stringify(value)).join('\n'));
  await writeFile(join(folder, 'learned.jsonl'), JSON.stringify({ japanese: item().japanese, reading: item().reading,
    glossZh: item().chinese, source: 'ai', confirmations: 100 }) + '\n');
  const hash = createHash('sha1').update(item().reading).digest('hex');
  const audioDir = join(folder, 'audio'); await mkdir(join(audioDir, hash.slice(0, 2)), { recursive: true });
  await writeFile(join(audioDir, hash.slice(0, 2), `${hash}.wav`), audio());
  const bootstrap = `import {Server} from 'node:http';const original=Server.prototype.listen;
    Server.prototype.listen=function(...args){this.once('listening',()=>console.log(JSON.stringify({port:this.address().port})));return original.apply(this,args);};
    await import(${JSON.stringify(new URL('../lexicon-service/server.mjs', import.meta.url).href)});`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', bootstrap], { env: {
    LEXICON_HOST: '127.0.0.1', LEXICON_PORT: '0', LEXICON_DATA: data, LEXICON_AUDIO: audioDir,
    LEXICON_NATIVE: join(folder, 'native'), LEXICON_LEARNED: join(folder, 'learned.jsonl'),
    SUPPLEMENT_DIR: join(folder, 'supplements'),
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { if (child.exitCode === null) { const end = once(child, 'exit'); child.kill('SIGTERM'); await end; } });
  const port = await new Promise((resolve, reject) => {
    let buffer = ''; const timer = setTimeout(() => reject(Error('startup timeout')), 3000);
    child.once('exit', code => { clearTimeout(timer); reject(Error(`exit ${code}`)); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.stdout.on('data', chunk => { buffer += chunk; for (;;) {
      const end = buffer.indexOf('\n'); if (end < 0) break;
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try { const event = JSON.parse(line); if (event.port) { clearTimeout(timer); resolve(event.port); } } catch {}
    } });
  });
  const post = body => fetch(`http://127.0.0.1:${port}/v1/supplements`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiVersion: 1, ...body }) });
  const missing = await (await post({ action: 'lookup', items: [item()] })).json();
  assert.equal(missing.results[0].status, 'miss', 'legacy learned does not become trusted supplemental cache');
  const blocked = await (await post({ action: 'lookup', items: [item({ lookupNames: ['眼鏡'] }),
    item({ id: 'same-meaning', meaning: 'soft cushion' })] })).json();
  assert.ok(blocked.results.every(result => result.status === 'blocked' && result.reason === 'formal-conflict'));
  const prepared = await (await post({ action: 'prepare', item: item() })).json();
  assert.equal(prepared.status, 'ready'); assert.equal(prepared.record.audioSource, 'prebuilt');
  const response = await fetch(`http://127.0.0.1:${port}${prepared.record.audioPath}`);
  assert.equal(response.status, 200); assert.equal(response.headers.get('x-speech-validation'), String(SPEECH_VALIDATION_VERSION));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), audio());
});

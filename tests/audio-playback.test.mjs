import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServices, Cancelled } from '../modules/services.js';
import { pcmWav } from './wav-fixture.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const clip = { data: new Uint8Array(pcmWav()), mimeType: 'audio/wav' };

function harness(t, behavior = {}) {
  const players = [], logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')));
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'AudioPlayer');
  Object.defineProperty(globalThis, 'AudioPlayer', { configurable: true, writable: true, value: class {
    constructor() {
      if (behavior.create) throw behavior.create;
      this.destroyed = 0; players.push(this);
    }
    onEnded(fn) { this.ended = fn; }
    onError(fn) { if (behavior.events) throw behavior.events; this.error = fn; }
    setBuffer(bytes) {
      if (behavior.buffer) throw behavior.buffer;
      this.bytes = bytes;
      if (behavior.bufferEvent) this.error(behavior.bufferEvent);
    }
    play() {
      this.plays = (this.plays || 0) + 1;
      if (behavior.play) throw behavior.play;
    }
    destroy() { this.destroyed++; }
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'AudioPlayer', previous);
    else delete globalThis.AudioPlayer;
  });
  const service = createServices({ speechProvider: 'host', audioTimeoutMs: 500 });
  t.after(() => service.dispose());
  return { service, players, logs };
}

test('current-target playback refusal identifies the host launch problem and releases the player', async (t) => {
  const failure = Object.assign(new Error('AudioPlayer.play() is unavailable while InkView target is _current'), { name: 'InvalidStateError' });
  const { service, players, logs } = harness(t, { play: failure });
  await assert.rejects(service.replay(clip), {
    message: '请在全屏学习页播放发音。', code: 'AUDIO_PLAYBACK', stage: 'play', reason: 'target-current',
  });
  assert.equal(players[0].destroyed, 1);
  assert.deepEqual(logs, ['[AIUI audio playback] {"stage":"play","reason":"target-current"}']);
});

test('buffer failures expose a bounded stage and never disclose raw URLs, words or provider text', async (t) => {
  const secret = 'private-word https://example.test/audio?signature=secret Bearer test-secret';
  const { service, players, logs } = harness(t, { buffer: new Error(`Invalid buffer ${secret}`) });
  await assert.rejects(service.replay(clip), (error) => {
    assert.equal(error.stage, 'buffer'); assert.equal(error.reason, 'audio-data');
    assert(!JSON.stringify(error).includes(secret)); assert(!error.message.includes(secret));
    return true;
  });
  assert.equal(players[0].plays, undefined);
  assert.equal(players[0].destroyed, 1);
  assert.deepEqual(logs, ['[AIUI audio playback] {"stage":"buffer","reason":"audio-data"}']);
});

test('player construction and event-registration failures settle without leaking a player', async (t) => {
  const { service, players } = harness(t, { events: new TypeError('handler is not a function') });
  await assert.rejects(service.replay(clip), { stage: 'events', reason: 'unavailable' });
  assert.equal(players[0].destroyed, 1);
  globalThis.AudioPlayer = class { constructor() { throw new Error('backend is not available'); } };
  await assert.rejects(service.replay(clip), { stage: 'create', reason: 'unavailable' });
});

test('a synchronous decoder event prevents play and is reported only once', async (t) => {
  const { service, players, logs } = harness(t, { bufferEvent: new Error('decode failed') });
  await assert.rejects(service.replay(clip), { stage: 'event', reason: 'audio-data' });
  assert.equal(players[0].plays, undefined);
  assert.equal(players[0].destroyed, 1);
  players[0].error(new Error('late provider detail'));
  assert.equal(logs.length, 1);
});

test('successful playback still waits for ended and cancellation suppresses late errors', async (t) => {
  const { service, players, logs } = harness(t);
  let complete = false;
  const pending = service.replay(clip).then(() => { complete = true; });
  await flush();
  assert.equal(complete, false);
  assert.equal(players[0].plays, 1);
  assert.deepEqual(players[0].bytes, clip.data);
  players[0].ended(); await pending;
  assert.equal(complete, true);
  assert.equal(players[0].destroyed, 1);
  const next = service.replay(clip);
  const rejected = assert.rejects(next, Cancelled);
  service.cancel(); await rejected;
  players[1].error(new Error('late provider detail')); players[1].ended();
  assert.equal(players[1].destroyed, 1);
  assert.deepEqual(logs, []);
});

test('playback refusal preserves cached bytes and replay never falls back to host TTS or a second download', async (t) => {
  const failure = Object.assign(new Error('AudioPlayer.play() is unavailable while InkView target is _current'), { name: 'InvalidStateError' });
  const { players } = harness(t, { play: failure });
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async () => { downloads++; return new Response(clip.data); });
  const service = createServices({ speechProvider: 'host', speechEndpoint: 'https://example.test/speech', audioTimeoutMs: 500 });
  t.after(() => service.dispose());
  const card = { japanese: '窓', reading: 'まど', dictionaryStatus: 'matched' };
  await service.prepareAudio(card);
  await assert.rejects(service.listen(card), { reason: 'target-current' });
  await assert.rejects(service.listen(card), { reason: 'target-current' });
  assert.equal(downloads, 1);
  assert.equal(service.isAudioReady(card), true);
  assert.equal(players.length, 2);
});

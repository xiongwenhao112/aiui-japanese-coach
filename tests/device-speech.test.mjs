import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServices, Cancelled } from '../modules/services.js';
import deviceConfig from '../config.js';
const config = { ...deviceConfig, speechProvider: 'host' };

const flush = () => new Promise((resolve) => setImmediate(resolve));

function host(context, synthesize) {
  const state = { calls: [], players: [], aborted: 0 };
  const completion = Promise.withResolvers();
  const task = { state: 'running', finished: completion.promise, abort() {
    this.state = 'aborted'; state.aborted++; completion.reject(new Cancelled());
  } };
  const globals = {
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    speechSynthesis: { synthesize: async (utterance, options) => {
      state.calls.push({ utterance, options });
      return synthesize ? synthesize(task, options) : task;
    } },
    SpeechAudioPlayer: class {
      constructor() {
        this.destroyed = 0;
        this.audioPlayer = { onCanplay: (callback) => { this.ready = callback; }, onEnded: (callback) => { this.end = callback; }, onError: (callback) => { this.error = callback; } };
        state.players.push(this);
      }
      play() { this.played = true; }
      destroy() { this.destroyed++; }
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    context.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else delete globalThis[name]; });
  }
  return { state, task, completion };
}

test('device synthesis sends only the kana word and waits for playback, rather than synthesis completion', async (context) => {
  const { state, task, completion } = host(context);
  const services = createServices({ ...config, speechVoice: 'device-configured-voice' });
  let ended = false;
  const pending = services.listen({ reading: 'ほん' }).then(() => { ended = true; });
  await flush();
  assert.equal(state.calls[0].utterance.text, 'ほん');
  assert.equal(state.calls[0].utterance.voice, 'device-configured-voice');
  assert.equal(state.calls[0].options.subtitles, 'none');
  assert.equal(state.players[0].played, undefined);
  state.players[0].ready();
  assert.equal(state.players[0].played, true);
  task.state = 'completed'; completion.resolve({ duration: 1 });
  await flush();
  assert.equal(ended, false);
  state.players[0].end();
  await pending;
  assert.equal(state.players[0].destroyed, 1);
});

test('direct speech works without streaming APIs and reports only request submission', async (context) => {
  const { state } = host(context);
  const requests = [];
  const previousAbort = Object.getOwnPropertyDescriptor(globalThis, 'AbortController');
  context.after(() => Object.defineProperty(globalThis, 'AbortController', previousAbort));
  delete globalThis.AbortController;
  delete globalThis.speechSynthesis.synthesize;
  delete globalThis.SpeechAudioPlayer;
  globalThis.speechSynthesis.speak = (utterance, mode) => requests.push({ utterance, mode });
  const services = createServices({ ...config, speechVoice: 'host-voice' });
  assert.deepEqual(await services.listen({ reading: 'りんご' }), { completed: false });
  assert.equal(requests[0].utterance.text, 'りんご');
  assert.equal(requests.length, 1, 'One lesson must not be split into three immediate requests');
  assert.equal(requests[0].utterance.voice, 'host-voice');
  assert.equal(requests[0].mode, 'immediate');
  assert.equal(state.players.length, 0);
  services.cancel();
});

test('wx-only glasses can request TTS without SpeechSynthesisUtterance or a player', async (context) => {
  host(context);
  delete globalThis.speechSynthesis;
  delete globalThis.SpeechSynthesisUtterance;
  delete globalThis.SpeechAudioPlayer;
  const requests = [];
  const services = createServices(config, { speech: { playTTS(text) { requests.push(text); return 'request-1'; } } });
  assert.deepEqual(await services.listen({ reading: 'ほん' }), { completed: false });
  assert.deepEqual(requests, ['ほん']);
});

test('failed direct requests do not retry through another speech path or claim success', async (context) => {
  const { state } = host(context);
  globalThis.speechSynthesis.speak = () => { throw new Error('Host unavailable'); };
  await assert.rejects(createServices(config).listen({ reading: 'ほん' }), /请求失败/);
  assert.equal(state.calls.length, 0);
  delete globalThis.speechSynthesis;
  const services = createServices(config, { speech: { playTTS: () => '' } });
  await assert.rejects(services.listen({ reading: 'ほん' }), /请求失败/);
});

test('leaving a card cancels both device playback and synthesis', async (context) => {
  const { state } = host(context);
  const services = createServices(config);
  const pending = services.listen({ reading: 'りんご' });
  const rejection = assert.rejects(pending, Cancelled);
  await flush();
  services.cancel();
  await rejection;
  assert.equal(state.calls[0].options.signal.aborted, true);
  assert.equal(state.players[0].destroyed, 1);
  assert.equal(state.aborted, 1);
});

test('a late synthesis task is aborted before it can create a player', async (context) => {
  const delivery = Promise.withResolvers();
  const { state, task } = host(context, () => delivery.promise);
  const services = createServices(config);
  const pending = services.listen({ reading: 'かぎ' });
  const rejection = assert.rejects(pending, Cancelled);
  await flush();
  services.cancel(); delivery.resolve(task);
  await rejection;
  assert.equal(state.players.length, 0);
  assert.equal(state.aborted, 1);
});

test('device provider failures are reported as a short playback error', async (context) => {
  host(context, () => { throw new Error('Host provider is not configured'); });
  await assert.rejects(createServices(config).listen({ reading: 'ほん' }), { message: '发音播放失败，请重试。' });
});

test('a stuck device playback times out and releases its task and player', async (context) => {
  const { state } = host(context);
  const services = createServices({ ...config, audioTimeoutMs: 20 });
  await assert.rejects(services.listen({ reading: 'ほん' }), /播放失败/);
  assert.equal(state.players[0].destroyed, 1);
  assert.equal(state.aborted, 1);
});

test('a provider task arriving after the synthesis timeout is still released', async (context) => {
  const delivery = Promise.withResolvers();
  const { state, task } = host(context, () => delivery.promise);
  const services = createServices({ ...config, audioTimeoutMs: 20 });
  await assert.rejects(services.listen({ reading: 'ほん' }), /播放失败/);
  delivery.resolve(task);
  await flush();
  assert.equal(state.players.length, 0);
  assert.equal(state.aborted, 1);
});

test('external speech receives kana only and ignores visual-only changes in its cache', async (context) => {
  const requests = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'AudioPlayer');
  context.after(() => { if (previous) Object.defineProperty(globalThis, 'AudioPlayer', previous); else delete globalThis.AudioPlayer; });
  globalThis.AudioPlayer = class {
    onEnded(callback) { this.ended = callback; }
    onError() {}
    setBuffer() {}
    play() { queueMicrotask(() => this.ended()); }
    destroy() {}
  };
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response(new Uint8Array([1, 2, 3]));
  });
  const services = createServices({ ...config, speechEndpoint: 'https://example.test/api/speech' });
  const card = { japanese: '冷蔵庫', reading: 'れいぞうこ', romaji: 'reizōko', chinesePronunciation: '雷佐阔' };
  await services.listen(card);
  await services.listen(card);
  await services.listen({ ...card, pronunciationNote: 'ぞう长音两拍', chinesePronunciation: '雷佐（拉长）阔' });
  await services.listen({ ...card, chinesePronunciation: '雷奏阔' });
  assert.deepEqual(requests, [
    { text: 'れいぞうこ' },
  ]);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { joinPcmWavs, readPcmWav } from '../speech-service/wav.mjs';
import { pcmWav } from './wav-fixture.mjs';

test('joining WAV clips keeps ordered PCM samples, inserts silence and writes a single header', () => {
  const wav = joinPcmWavs([pcmWav([10, 20]), pcmWav([30])], 10);
  const clip = readPcmWav(wav);
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.readUInt32LE(40), clip.pcm.length);
  assert.equal(clip.pcm.readInt16LE(0), 10);
  assert.equal(clip.pcm.readInt16LE(2), 20);
  assert(clip.pcm.subarray(4, -2).every((byte) => byte === 0));
  assert.equal(clip.pcm.readInt16LE(clip.pcm.length - 2), 30);
  assert.equal(clip.pcm.length, (2 + 240 + 1) * 2);
});

test('invalid or mismatched audio is rejected instead of producing corrupt speech', () => {
  assert.throws(() => joinPcmWavs([pcmWav(), pcmWav([1], 16000)]), /格式不一致/);
  assert.throws(() => readPcmWav(pcmWav().subarray(0, 45)), /无效|不完整/);
  const compressed = pcmWav(); compressed.writeUInt16LE(6, 20);
  assert.throws(() => readPcmWav(compressed), /PCM/);
});

test('real provider streaming-size WAV headers are rebuilt with the downloaded PCM size', () => {
  const streamed = pcmWav([100, -200, 300]);
  streamed.writeUInt32LE(0x7fffffbf, 4);
  streamed.writeUInt32LE(0x7fffff9b, 40);
  const normalized = joinPcmWavs([streamed], 0);
  assert.equal(normalized.readUInt32LE(4), normalized.length - 8);
  assert.equal(normalized.readUInt32LE(40), 6);
  assert.deepEqual(readPcmWav(normalized).pcm, pcmWav([100, -200, 300]).subarray(44));
  const unmatched = Buffer.from(streamed);
  unmatched.writeUInt32LE(0x7fffffff, 40);
  assert.throws(() => readPcmWav(unmatched), /不完整/);
});

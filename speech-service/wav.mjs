import { readPcmWav as read, joinPcmWavs as join } from '../modules/wav.js';

export function readPcmWav(input) {
  const result = read(input);
  return { ...result, format: Buffer.from(result.format), pcm: Buffer.from(result.pcm) };
}

export function joinPcmWavs(clips, pauseMs = 180) {
  return Buffer.from(join(clips, pauseMs));
}

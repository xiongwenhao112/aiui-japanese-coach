// Portable PCM WAV handling: Ink has typed arrays/DataView, not Node Buffer.
export const MAX_AUDIO_BYTES = 2 * 1024 * 1024;
const tag = (bytes, offset) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
const concat = (chunks) => {
  const result = new Uint8Array(chunks.reduce((size, bytes) => size + bytes.length, 0));
  let offset = 0;
  for (const bytes of chunks) { result.set(bytes, offset); offset += bytes.length; }
  return result;
};

export function readPcmWav(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 44 || bytes.length > MAX_AUDIO_BYTES || tag(bytes, 0) !== 'RIFF' || tag(bytes, 8) !== 'WAVE') {
    throw new Error('语音服务返回了无效 WAV 音频。');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const declaredSize = view.getUint32(4, true);
  const streaming = declaredSize === 0x7fffffbf || declaredSize === 0xffffffff;
  if (!streaming && declaredSize + 8 > bytes.length) throw new Error('语音服务返回了无效 WAV 音频。');
  const limit = streaming ? bytes.length : declaredSize + 8;
  let format;
  const data = [];
  for (let offset = 12; offset + 8 <= limit;) {
    const type = tag(bytes, offset);
    const declared = view.getUint32(offset + 4, true);
    const unknownSize = (declaredSize === 0x7fffffbf && declared === 0x7fffff9b) ||
      (declaredSize === 0xffffffff && declared === 0xffffffff);
    const size = type === 'data' && unknownSize ? limit - offset - 8 : declared;
    const end = offset + 8 + size;
    if (end > limit) throw new Error('语音音频不完整。');
    if (type === 'fmt ') format = bytes.subarray(offset + 8, end);
    if (type === 'data') data.push(bytes.subarray(offset + 8, end));
    offset = end + size % 2;
  }
  if (!format || format.length < 16) throw new Error('语音服务需要返回 PCM WAV 音频。');
  const fmt = new DataView(format.buffer, format.byteOffset, format.byteLength);
  if (fmt.getUint16(0, true) !== 1) throw new Error('语音服务需要返回 PCM WAV 音频。');
  const channels = fmt.getUint16(2, true);
  const sampleRate = fmt.getUint32(4, true);
  const bits = fmt.getUint16(14, true);
  const blockAlign = fmt.getUint16(12, true);
  const pcm = concat(data);
  if (![1, 2].includes(channels) || ![8, 16, 24, 32].includes(bits) || sampleRate < 8000 || sampleRate > 192000 ||
      blockAlign !== channels * bits / 8 || fmt.getUint32(8, true) !== sampleRate * blockAlign ||
      !pcm.length || pcm.length % blockAlign) throw new Error('语音音频参数异常。');
  return { format: format.subarray(0, 16), pcm, channels, sampleRate, bits, blockAlign };
}

export function joinPcmWavs(clips, pauseMs = 180) {
  if (!clips.length) throw new Error('没有可播放的语音。');
  const parts = clips.map(readPcmWav);
  const first = parts[0];
  if (parts.some((part) => part.format.some((byte, index) => byte !== first.format[index]))) {
    throw new Error('语音片段格式不一致，请重试。');
  }
  const pause = new Uint8Array(Math.round(first.sampleRate * pauseMs / 1000) * first.blockAlign);
  if (first.bits === 8) pause.fill(128);
  const size = parts.reduce((total, part) => total + part.pcm.length, 0) + pause.length * (parts.length - 1);
  const length = 44 + size + size % 2;
  if (length > MAX_AUDIO_BYTES) throw new Error('音频数据超过上限。');
  const result = new Uint8Array(length);
  const view = new DataView(result.buffer);
  const writeTag = (text, offset) => result.set(Array.from(text, (letter) => letter.charCodeAt(0)), offset);
  writeTag('RIFF', 0); view.setUint32(4, length - 8, true); writeTag('WAVE', 8);
  writeTag('fmt ', 12); view.setUint32(16, 16, true); result.set(first.format, 20);
  writeTag('data', 36); view.setUint32(40, size, true);
  let offset = 44;
  for (const [index, part] of parts.entries()) {
    if (index) { result.set(pause, offset); offset += pause.length; }
    result.set(part.pcm, offset); offset += part.pcm.length;
  }
  return result;
}

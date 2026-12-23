import config from '../config.js';
import { VISION_PROMPT, parseObjects } from './recognition.js';
import { buildLessonText, canSpeakCard } from './words.js';
import { createBailianSpeech } from './bailian-speech.js';
import { createRemoteSpeech } from './remote-speech.js';
import { createSpeechRequest } from './speech-network.js';
import { resolveLearningCards, dedupeLearningCards, pendingCard, SELECTION_SYSTEM_PROMPT } from './dictionary-learning.js';
import { prepareScene as prepareSceneWork, boundedPreparation, pronunciationKey, AUDIO_CACHE_LIMIT } from './preparation.js';
import { createExperienceMetrics } from './experience-metrics.js';
import { createExperienceUpload } from './experience-upload.js';
import { readPcmWav } from './wav.js';
import { createLexiconResolver, cardFromRow, validatedResolutions } from './lexicon-resolve.js';
import { createDiagnostics } from './diagnostics.js';
import { createLearner } from './learner.js';
import { createSupplements } from './supplements.js';
import { japaneseDurationLimit } from './speech-protocol.js';
import { createModelTextRequest } from './model-stream.js';

export class Cancelled extends Error {
  constructor() { super('操作已取消'); this.name = 'Cancelled'; }
}

function stopTracks(stream) {
  if (stream) stream.getTracks().forEach((track) => track.stop());
}

export function deadline(promise, milliseconds, message, onTimeout) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (onTimeout) onTimeout();
      reject(new Error(message));
    }, milliseconds);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export async function blobDataUrl(blob, deviceApis) {
  const bytes = await blob.arrayBuffer();
  return `data:${blob.type || 'image/jpeg'};base64,${deviceApis.arrayBufferToBase64(bytes)}`;
}

// Host errors can contain URLs or provider details. Expose only a bounded
// camera reason and a useful retry instruction, never the original message.
function cameraFailure(error, stage, knownReason) {
  const detail = `${error?.name || ''} ${error?.message || ''}`;
  const reason = knownReason || (/NotAllowed|Permission|权限|授权/i.test(detail) ? 'permission'
    : /interaction|interactive|用户交互/i.test(detail) ? 'interaction'
      : /NotFound|no camera|device.not.found/i.test(detail) ? 'no-device'
        : /尚未选择图片|no (?:uploaded )?image/i.test(detail) ? 'missing-input'
          : /拍照等待较久|timeout|timed out/i.test(detail) ? 'timeout'
            : /AbortError|cancelled|canceled/i.test(detail) ? 'host-cancelled' : 'capture-failed');
  const messages = {
    permission: '相机未获授权，请授权后重试。',
    interaction: '相机暂未接受拍照操作，请轻触重试。',
    'no-device': '相机暂不可用，请检查设备后重试。',
    unavailable: '相机暂不可用，请检查设备后重试。',
    'missing-input': '未获取到测试照片，请在模拟器选择图片后重试。',
    timeout: '拍照等待较久，请检查相机后重试。',
    empty: '照片为空，请重新拍摄。',
    'too-large': '照片数据过大，请调整取景后重拍。',
    'host-cancelled': '拍照已中断，请轻触重试。',
    'capture-failed': '未能获取照片，请轻触重试。',
  };
  return Object.assign(new Error(messages[reason]), { code: 'CAMERA_CAPTURE', stage, reason });
}

export function createServices(options = config, deviceApis) {
  let generation = 0;
  let visionGeneration = 0;
  let microphoneStream;
  let session;
  let modelRequest;
  let recorderControl;
  let player;
  let cancelPlayback;
  let speechAbort;
  let sceneAbort;
  let resolveAbort;
  let retryAbort;
  let experience;
  const telemetry = createExperienceUpload({ endpoint: options.metricsEndpoint, token: options.speechToken, appVersion: options.appVersion || '1.0.0' },
    createSpeechRequest(deviceApis));
  const metricSink = (event) => {
    if (options.onExperienceMetric) options.onExperienceMetric(event);
    else console.info('[AIUI experience]', JSON.stringify(event));
    telemetry.record(event);
  };
  const audioCache = new Map();
  const diagnostics = options.diagnosticEndpoint
    ? createDiagnostics({ endpoint: options.diagnosticEndpoint, appVersion: options.appVersion, timeoutMs: options.diagnosticTimeoutMs })
    : null;
  const learner = options.learnEndpoint
    ? createLearner({ endpoint: options.learnEndpoint, timeoutMs: options.learnTimeoutMs })
    : null;
  const resolver = options.lexiconEndpoint
    ? createLexiconResolver({ endpoint: options.lexiconEndpoint, timeoutMs: options.resolveTimeoutMs || 8000 })
    : null;
  const supplements = options.supplementEndpoint ? createSupplements({
    endpoint: options.supplementEndpoint, timeoutMs: options.wordPreparationTimeoutMs || 25000,
  }, createSpeechRequest(deviceApis)) : null;
  const bailian = options.speechProvider === 'bailian'
    ? createBailianSpeech(options.bailianSpeech || {}, createSpeechRequest(deviceApis), options.pronunciationClips, options.dictionary) : null;
  const remote = options.speechProvider === 'server' ? createRemoteSpeech({
    endpoint: options.speechEndpoint, token: options.speechToken,
    timeoutMs: options.wordPreparationTimeoutMs || 25000,
    getTraceId: () => experience?.traceId,
  }, createSpeechRequest(deviceApis)) : null;
  const bundled = remote ? createBailianSpeech({}, createSpeechRequest(deviceApis), options.pronunciationClips) : bailian;

  const assertCurrent = (ticket) => { if (ticket !== generation) throw new Cancelled(); };
  const assertVision = (ticket) => { if (ticket !== visionGeneration) throw new Cancelled(); };

  function stopAudio() {
    if (cancelPlayback) cancelPlayback();
    if (player) { try { player.destroy(); } catch { /* Already released. */ } }
    player = undefined;
    cancelPlayback = undefined;
  }

  function cancelAudio() {
    generation += 1;
    stopTracks(microphoneStream);
    microphoneStream = undefined;
    if (recorderControl) recorderControl.cancel();
    recorderControl = undefined;
    if (speechAbort) speechAbort.abort();
    speechAbort = undefined;
    stopAudio();
  }

  function cancelRecognition() {
    visionGeneration += 1;
    modelRequest?.cancel();
    modelRequest = undefined;
    resolveAbort?.abort();
    resolveAbort = undefined;
    options.dictionary?.cancel?.();
    if (session) { try { session.destroy(); } catch { /* Already closed. */ } }
    session = undefined;
  }
  function cancelRetry() {
    if (!retryAbort) return;
    retryAbort.abort(); retryAbort = undefined; cancelRecognition();
  }
  function cancel() { sceneAbort?.abort(); sceneAbort = undefined; cancelRetry(); cancelRecognition(); cancelAudio(); learner?.cancel(); supplements?.cancel(); }

  async function capture() {
    experience?.finish([], 'cancelled');
    experience = createExperienceMetrics(metricSink);
    const metrics = experience;
    metrics.phase('capturing');
    const ticket = visionGeneration;
    const started = Date.now();
    let stage = 'create-camera', knownReason, photoBytes;
    try {
    const camera = deviceApis?.media?.createCameraContext();
    if (typeof camera?.takePhoto !== 'function') { knownReason = 'unavailable'; throw new Error(); }
    stage = 'take-photo';
    const photo = await deadline(camera.takePhoto({
      quality: 'high', mode: 'wide', enableSystemPreview: true,
    }), 20000, '拍照等待较久，请检查相机后重试。');
    assertVision(ticket);
    stage = 'validate-photo';
    photoBytes = photo?.data?.byteLength || 0;
    if (!photoBytes) { knownReason = 'empty'; throw new Error(); }
    if (photoBytes > options.photoMaxBytes) { knownReason = 'too-large'; throw new Error(); }
    console.info('[AIUI recognition]', JSON.stringify({ stage: 'camera', elapsedMs: Date.now() - started, photoBytes: photo.data.byteLength }));
    return new Blob([photo.data], { type: photo.mimeType || 'image/jpeg' });
    } catch (error) {
      const cancelled = ticket !== visionGeneration || error instanceof Cancelled;
      const failure = cancelled ? new Cancelled() : cameraFailure(error, stage, knownReason);
      if (!cancelled) console.warn('[AIUI camera]', JSON.stringify({ stage: failure.stage, reason: failure.reason,
        elapsedMs: Date.now() - started, ...(Number.isFinite(photoBytes) ? { photoBytes } : {}) }));
      metrics.finish([], cancelled ? 'cancelled' : 'error');
      if (experience === metrics) experience = undefined;
      throw failure;
    }
  }

  async function openModel(ticket, systemPrompt = VISION_PROMPT) {
    if (typeof LanguageModel === 'undefined' || await deadline(LanguageModel.availability(), 5000,
      '图片学习服务连接超时，请稍后重试。') !== 'available') {
      throw new Error('图片学习服务暂不可用，请稍后重试。');
    }
    assertVision(ticket);
    let expired = false;
    return deadline(LanguageModel.create({
      ...(options.model ? { model: options.model } : {}),
      initialPrompts: [{ role: 'system', content: systemPrompt }],
    }).then((active) => {
      if (expired || ticket !== visionGeneration) { active.destroy(); throw new Cancelled(); }
      return active;
    }), 10000, '图片学习服务连接超时，请稍后重试。', () => { expired = true; });
  }

  async function askWithText(prompt, ticket, kind = 'repair') {
    // Never reuse/clone the visual session: its history contains the photo.
    const active = await openModel(ticket, SELECTION_SYSTEM_PROMPT);
    try {
      assertVision(ticket);
      session = active;
      return await askModel(active, prompt, ticket, options.verificationTimeoutMs || options.modelTimeoutMs,
      '联网核对超时，请点击重试核对。', kind);
    } finally {
      try { active.destroy(); } catch { /* Already cancelled. */ }
      if (session === active) session = undefined;
    }
  }

  async function askModel(active, input, ticket, timeoutMs, timeoutMessage, kind) {
    assertVision(ticket);
    const request = createModelTextRequest(active, input, {
      timeoutMs,
      onTiming: (timing) => console.info('[AIUI recognition]', JSON.stringify({
        stage: 'model-stream', kind,
        transport: typeof active.promptStreaming === 'function' ? 'stream' : 'prompt', ...timing,
      })),
    });
    modelRequest = request;
    try {
      const answer = await request.finished;
      assertVision(ticket);
      return answer;
    } catch (error) {
      assertVision(ticket);
      if (error?.code === 'MODEL_TIMEOUT') throw new Error(timeoutMessage);
      throw error;
    } finally {
      if (modelRequest === request) modelRequest = undefined;
    }
  }

  async function identify(photo, onProgress, onCards) {
    const ticket = visionGeneration;
    const started = Date.now();
    const active = await openModel(ticket);
    let visionReleased = false;
    console.info('[AIUI recognition]', JSON.stringify({ stage: 'model-open', elapsedMs: Date.now() - started }));
    try {
      assertVision(ticket);
      session = active;
      const encodingStarted = Date.now();
      let url = await blobDataUrl(photo, deviceApis);
      assertVision(ticket);
      console.info('[AIUI recognition]', JSON.stringify({ stage: 'image-encode', elapsedMs: Date.now() - encodingStarted, photoBytes: photo.size }));
      const modelStarted = Date.now();
      const answer = await askModel(active, [{ role: 'user', content: [
        { type: 'text', text: '识别本图，按objects结构返回。' },
        { type: 'image_url', image_url: { url } },
      ] }], ticket, options.modelTimeoutMs, '识别时间较长，请重试。', 'vision');
      assertVision(ticket);
      console.info('[AIUI recognition]', JSON.stringify({ stage: 'vision-response', elapsedMs: Date.now() - modelStarted }));
      // The image is submitted exactly once. Release its model history before lookup/selection.
      visionReleased = true;
      try { active.destroy(); } catch { /* Already cancelled. */ }
      if (session === active) session = undefined;
      const drafts = parseObjects(answer, { draft: true });
      diagnostics?.vision(experience?.traceId, answer, drafts);
      url = '';
      photo = undefined;
      if (!drafts.length) return [];
      // Declared before any publish(): the deterministic pass below calls
      // publish() before the verification stage runs.
      let verificationRequests = 0;
      let firstReady = false;
      const publish = (cards) => {
        assertVision(ticket);
        const ready = cards.filter(card => !card.needsChoose && canSpeakCard(card)).length;
        if (ready && !firstReady) {
          firstReady = true;
          console.info('[AIUI recognition]', JSON.stringify({ stage: 'first-cards', elapsedMs: Date.now() - started, ready }));
        }
        onCards?.(cards);
      };
      onCards?.(drafts.map(pendingCard));

      // Deterministic hits need no second model request. Unresolved candidates
      // use full dictionary verification in independent text-only sessions.
      // Real ambiguity must not be bypassed by a curated-name regex.
      let hits = [];
      let ambiguous = 0;
      let misses = drafts;
      if (resolver) {
        assertVision(ticket);
        const controller = new AbortController();
        resolveAbort = controller;
        try {
          const answer = await resolver.resolve(drafts, controller.signal);
          assertVision(ticket);
          diagnostics?.send(experience?.traceId, 'error', {
            where: 'resolve-ok', name: 'ok',
            message: String(answer?.results?.length ?? -1),
          });
          if (answer) {
            const byId = validatedResolutions(answer, drafts);
            hits = [];
            ambiguous = 0;
            misses = [];
            for (const draft of drafts) {
              const result = byId.get(draft.id);
              if (result?.status === 'hit' && result.row) hits.push(cardFromRow(result.row, draft, answer.edition));
              else {
                if (result?.status === 'ambiguous') ambiguous++;
                misses.push(result?.status === 'ambiguous' && result.candidates?.length >= 2
                  ? { ...draft, requiresSemanticSelection: true } : draft);
              }
            }
            console.info('[AIUI lexicon]', JSON.stringify({ stage: 'resolve', hit: hits.length, ambiguous, miss: misses.length - ambiguous }));
            diagnostics?.resolve(experience?.traceId, { hit: hits.length, ambiguous, miss: misses.length - ambiguous });
          }
        } catch (error) {
          assertVision(ticket);
          console.warn('[AIUI lexicon]', error?.message || 'fallback to model selection');
          hits = []; ambiguous = 0; misses = drafts;
        } finally {
          if (resolveAbort === controller) resolveAbort = undefined;
          controller.abort();
        }
      }
      if (hits.length) publish(dedupeLearningCards([...hits, ...misses.map(pendingCard)]));
      // Verification publishes incremental results for the unresolved words.
      // Every publish retains hits with queued audio and all unresolved objects,
      // including when text selection reaches the preparation deadline.
      const publishMerged = (list) => publish(dedupeLearningCards([...hits, ...list]));
      console.info('[AIUI recognition]', JSON.stringify({ stage: 'vision', elapsedMs: Date.now() - started, objects: drafts.length }));
      const verificationStarted = Date.now();
      const cards = await resolveLearningCards(misses, options.dictionary, (prompt, pass) => {
        verificationRequests++;
        return askWithText(prompt, ticket, pass > 0 ? 'repair' : 'selection');
      }, () => assertVision(ticket), onProgress, publishMerged);
      assertVision(ticket);
      console.info('[AIUI recognition]', JSON.stringify({ stage: 'verification', elapsedMs: Date.now() - verificationStarted,
        modelRequests: verificationRequests,
        matched: cards.filter((card) => card.dictionaryStatus === 'matched').length,
        ai: cards.filter((card) => card.dictionaryStatus === 'ai').length,
        pending: cards.filter((card) => card.dictionaryStatus !== 'skipped' && !canSpeakCard(card)).length,
        skipped: cards.filter((card) => card.dictionaryStatus === 'skipped').length }));
      console.info('[AIUI recognition]', JSON.stringify({ stage: 'complete', elapsedMs: Date.now() - started,
        dictionary: options.dictionary.stats?.() }));
      // Keep the photo's object order for the card reel.
      const merged = new Map([...hits, ...cards].map((card) => [card.id, card]));
      const result = dedupeLearningCards(drafts.map((draft) => merged.get(draft.id)).filter(Boolean));
      if (!supplements) learner?.report(result);
      return result;
    } finally {
      if (!visionReleased) { try { active.destroy(); } catch { /* Session may have timed out. */ } }
      if (session === active) session = undefined;
    }
  }

  async function recheck(cards, onProgress, onCards) {
    const ticket = visionGeneration;
    const targets = cards.filter((card) => !canSpeakCard(card));
    if (!targets.length) return cards;
    // Complete first-pass object evidence is sufficient for text-only retry.
    // Legacy/incomplete cards cannot invent missing visual evidence after release.
    if (targets.some(card => card.verificationIssue === 'incomplete-evidence' || !card.chinese || card.visible !== true ||
      (!card.meaning && !card.objectDescription))) throw new Error('物品信息不足，请重新拍照。');
    assertVision(ticket);
    const updated = await resolveLearningCards(targets, options.dictionary,
      (prompt) => askWithText(prompt, ticket), () => assertVision(ticket), onProgress,
      onCards ? (partial) => onCards(dedupeLearningCards([...cards.filter(canSpeakCard), ...partial])) : undefined);
    assertVision(ticket);
    return dedupeLearningCards([...cards.filter(canSpeakCard), ...updated]);
  }

  function play(setup, onStarted) {
    stopAudio();
    return new Promise((resolve, reject) => {
      let audio;
      let settled = false;
      let timer;
      // Runtime errors can contain URLs or provider details. Only fixed reason
      // codes leave this boundary; the original error is never logged/uploaded.
      const fail = (error, stage) => {
        if (settled) return;
        const detail = `${error?.name || ''} ${error?.message || error?.errMsg || ''}`;
        let reason = 'unknown';
        let message = '无法播放这段音频，请重试。';
        if (/target.*_current/i.test(detail)) {
          reason = 'target-current'; message = '请在全屏学习页播放发音。';
        } else if (/non-interactive|not interactive/i.test(detail)) {
          reason = 'not-interactive'; message = '请返回全屏学习页后再点选发音。';
        } else if (/NotAllowed|Permission|user gesture|user activation/i.test(detail)) {
          reason = 'activation'; message = '请轻触词卡，允许播放后重试。';
        } else if (/not available|not configured|not supported|NotSupported|not a function/i.test(detail)) {
          reason = 'unavailable'; message = '当前环境的音频播放接口不可用。';
        } else if (/decode|format|InvalidCharacter|buffer|ArrayBuffer|TypedArray/i.test(detail)) {
          reason = 'audio-data'; message = '音频读取失败，请重试。';
        } else if (/InvalidState/i.test(detail)) reason = 'invalid-state';
        const event = { stage, reason };
        console.warn('[AIUI audio playback]', JSON.stringify(event));
        diagnostics?.send(experience?.traceId, 'playback', event);
        finish(Object.assign(new Error(message), { code: 'AUDIO_PLAYBACK', stage, reason }));
      };
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (audio && player === audio) { player = undefined; cancelPlayback = undefined; }
        try { audio?.destroy(); } catch { /* Already released. */ }
        if (error) reject(error); else resolve();
      };
      let stage = 'create';
      try {
        if (typeof AudioPlayer === 'undefined') throw new Error('AudioPlayer is not available');
        audio = new AudioPlayer();
        player = audio;
        cancelPlayback = () => finish(new Cancelled());
        stage = 'events';
        audio.onEnded(() => finish());
        audio.onError((error) => fail(error, 'event'));
        timer = setTimeout(() => finish(new Error('音频播放超时，请重试。')), options.audioTimeoutMs);
        stage = 'buffer';
        setup(audio);
        if (settled) return;
        stage = 'play';
        audio.play();
        if (settled) return;
        stage = 'notify';
        onStarted?.();
      } catch (error) { fail(error, stage); }
    });
  }

  async function speakOnDevice(text, onStarted) {
    // Direct speech is the documented entry point for short spoken prompts.
    // Some glasses hosts expose it without the newer streaming task/player API.
    // It returns no completion event: do not report it as finished playback.
    if (typeof globalThis.speechSynthesis?.speak === 'function' && typeof SpeechSynthesisUtterance !== 'undefined') {
      stopAudio();
      const utterance = new SpeechSynthesisUtterance(text);
      if (options.speechVoice) utterance.voice = options.speechVoice;
      try {
        speechSynthesis.speak(utterance, 'immediate');
        onStarted?.();
        console.info('[AIUI speech] direct request submitted');
        return { completed: false };
      } catch (error) {
        console.warn('[AIUI speech direct]', error?.message || 'Request failed');
        throw new Error('发音请求失败，请重试。');
      }
    }
    if (typeof deviceApis?.speech?.playTTS === 'function') {
      stopAudio();
      try {
        const requestId = deviceApis.speech.playTTS(text);
        if (typeof requestId !== 'string' || !requestId) throw new Error('Empty speech request ID');
        onStarted?.();
        console.info('[AIUI speech] wx direct request submitted');
        return { completed: false };
      } catch (error) {
        console.warn('[AIUI speech wx]', error?.message || 'Request failed');
        throw new Error('发音请求失败，请重试。');
      }
    }
    if (!globalThis.speechSynthesis?.synthesize || typeof SpeechSynthesisUtterance === 'undefined' || typeof SpeechAudioPlayer === 'undefined') {
      console.warn('[AIUI speech] No supported speech API; Ink:', globalThis.navigator?.versions?.ink || 'unknown');
      throw new Error('当前眼镜的发音接口不可用，请检查 Rokid AI 版本。');
    }
    stopAudio();
    const ticket = generation;
    const abort = new AbortController();
    speechAbort = abort;
    let task;
    try {
      // Ink does not implement language switching through utterance.lang.
      // Submit the whole lesson once so immediate playback does not interrupt
      // the preceding field when the language changes.
      const utterance = new SpeechSynthesisUtterance(text);
      if (options.speechVoice) utterance.voice = options.speechVoice;
      const request = speechSynthesis.synthesize(utterance, {
        subtitles: 'none', signal: abort.signal,
      }).then((result) => {
        if (abort.signal.aborted || ticket !== generation) {
          result.finished.catch(() => {});
          try { result.abort(); } catch { /* Already ended. */ }
          throw new Cancelled();
        }
        return result;
      });
      task = await deadline(request, options.audioTimeoutMs, '发音等待较久，请重试。', () => abort.abort());
      task.finished.catch(() => {});
      assertCurrent(ticket);
      await new Promise((resolve, reject) => {
        const active = new SpeechAudioPlayer(task);
        player = active;
        let settled = false;
        let started = false;
        let timer;
        const finish = (error) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          if (player === active) { player = undefined; cancelPlayback = undefined; }
          try { active.destroy(); } catch { /* Already released. */ }
          if (error) reject(error); else resolve();
        };
        cancelPlayback = () => finish(new Cancelled());
        active.audioPlayer.onCanplay(() => {
          if (settled || started) return;
          started = true;
          try { active.play(); onStarted?.(); } catch (error) { console.warn('[AIUI speech play]', error?.message || 'Play failed'); finish(new Error('发音播放失败，请重试。')); }
        });
        active.audioPlayer.onEnded(() => finish());
        active.audioPlayer.onError((error) => { console.warn('[AIUI speech audio]', error?.message || 'Audio error'); finish(new Error('发音播放失败，请重试。')); });
        task.finished.catch(() => finish(new Error('发音播放失败，请重试。')));
        timer = setTimeout(() => finish(new Error('发音等待较久，请重试。')), options.audioTimeoutMs);
      });
    } catch (error) {
      if (error instanceof Cancelled || ticket !== generation) throw new Cancelled();
      console.warn('[AIUI speech]', error?.message || 'Playback failed');
      throw new Error('发音播放失败，请重试。');
    } finally {
      if (speechAbort === abort) speechAbort = undefined;
      if (task?.state === 'running') { try { task.abort(); } catch { /* Already ended. */ } }
    }
  }

  function isAudioReady(card) {
    return canSpeakCard(card) && audioCache.has(pronunciationKey(card));
  }
  function canPrepareLocally(card) {
    // With a static endpoint, even a bundled fallback first checks the native
    // recording service. Keep that operation inside the bounded network queue.
    return canSpeakCard(card) && (isAudioReady(card) || !(supplements && card.dictionaryStatus === 'ai') && !options.audioEndpoint
      && Boolean(bundled?.canPrepareLocally(buildLessonText(card), card)));
  }

  // Prebuilt pack first: one static GET replaces TTS plus ASR verification for
  // every word the dictionary already covers. A miss falls through silently.
  async function staticAudio(text, signal, word) {
    if (!options.audioEndpoint) return null;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort);
    const timer = setTimeout(() => controller.abort(), options.staticAudioTimeoutMs || 8000);
    try {
      // v=2 keeps an intermediary cache from replaying a pre-native response;
      // word lets the server pick the clip recorded for this spelling.
      const query = `v=2&reading=${encodeURIComponent(text)}${word ? `&word=${encodeURIComponent(word)}` : ''}`;
      const response = await fetch(`${options.audioEndpoint}?${query}`, { signal: controller.signal });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error('静态音频服务暂不可用');
      const bytes = new Uint8Array(await response.arrayBuffer());
      const wav = readPcmWav(bytes);
      const seconds = wav.pcm.length / wav.blockAlign / wav.sampleRate;
      if (!Number.isFinite(seconds) || seconds < 0.2 || seconds > japaneseDurationLimit(text)) {
        throw new Error('静态音频时长异常');
      }
      return bytes;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  async function prepareAudio(card, signal) {
    if (signal?.aborted) throw new Cancelled();
    const text = buildLessonText(card);
    const key = pronunciationKey(card);
    if (audioCache.has(key)) {
      const cached = audioCache.get(key);
      audioCache.delete(key); audioCache.set(key, cached);
      return cached;
    }
    let bytes = null;
    if (supplements && card.dictionaryStatus === 'ai') {
      // Only cards that passed full dictionary absence and AI field checks
      // reach this path. The server rechecks absence, then reuses or prepares
      // a separately identified AI record and its persisted audio.
      try { bytes = await supplements.prepare(card, signal); }
      catch (error) {
        if (['WORD_MISMATCH', 'INCOMPLETE_EVIDENCE'].includes(error?.code)) {
          options.dictionary?.invalidate?.(card.japanese);
          error.card = { ...card, dictionaryStatus: error.code === 'INCOMPLETE_EVIDENCE' ? 'skipped' : 'uncertain', recognitionReading: card.reading,
            reading: '待核对', romaji: '暂缺', verificationIssue: error.code === 'INCOMPLETE_EVIDENCE' ? 'incomplete-evidence' : 'supplement-conflict',
            pronunciationNote: error.message, loadIssue: 'word' };
        }
        throw error;
      }
    } else if (options.audioEndpoint) {
      try { bytes = await staticAudio(text, signal, card?.japanese); }
      catch (error) {
        if (signal?.aborted || error instanceof Cancelled) throw new Cancelled();
        console.warn('[AIUI static audio]', error?.message || 'fallback to synthesis');
      }
    }
    if (bytes) { /* served from the prebuilt pack */ }
    else if (bundled?.canPrepareLocally(text, card)) bytes = await bundled.synthesize(text, signal, card);
    else if (bailian) bytes = await bailian.synthesize(text, signal, card);
    else if (remote) {
      try { bytes = await remote.synthesize(text, signal, card); }
      catch (error) {
        if (error?.code === 'WORD_MISMATCH') {
          options.dictionary?.invalidate?.(card.japanese);
          error.card = { ...card, dictionaryStatus: 'uncertain', recognitionReading: card.reading,
            reading: '待核对', romaji: '暂缺', verificationIssue: 'dictionary-version',
            pronunciationNote: '词条需要重新核对，点选重试。', loadIssue: 'word' };
        }
        throw error;
      }
    }
    else if (options.speechEndpoint) {
      const response = await fetch(options.speechEndpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json',
          ...(options.speechToken ? { 'X-Study-Token': options.speechToken } : {}) },
        body: JSON.stringify({ text }), signal,
      });
      if (!response.ok) throw new Error('示范音服务暂不可用，请稍后重试。');
      bytes = new Uint8Array(await response.arrayBuffer());
      if (!bytes.length || bytes.length > 2 * 1024 * 1024) throw new Error('示范音格式异常，请重试。');
    } else throw new Error('当前语音服务无法预加载，请配置日语语音服务。');
    if (signal?.aborted) throw new Cancelled();
    // The memory budget limits resident audio, never the number of word cards.
    // Concurrent requests for the same key replace it without evicting a sibling.
    audioCache.delete(key);
    while (audioCache.size >= AUDIO_CACHE_LIMIT) audioCache.delete(audioCache.keys().next().value);
    audioCache.set(key, bytes);
    return bytes;
  }

  async function trackedPrepareAudio(card, signal) {
    const started = Date.now();
    try {
      const bytes = await prepareAudio(card, signal);
      diagnostics?.send(experience?.traceId, 'prepare',
        { event: 'ok', reading: card.reading, ms: Date.now() - started, bytes: bytes?.length || 0 });
      return bytes;
    } catch (error) {
      diagnostics?.send(experience?.traceId, 'prepare',
        { event: 'fail', reading: card.reading, ms: Date.now() - started, msg: String(error?.message || '').slice(0, 80) });
      throw error;
    }
  }

  function cancelScenePreparation() {
    sceneAbort?.abort();
    sceneAbort = undefined;
  }

  async function prepareScene(photo, onPhase, onCards, onEnter) {
    sceneAbort?.abort();
    const controller = new AbortController();
    sceneAbort = controller;
    const metrics = experience || createExperienceMetrics(metricSink);
    experience = metrics;
    let latest = [];
    metrics.phase('recognizing');
    try {
      const result = await prepareSceneWork({ identify: (phase, cards) => identify(photo, phase, cards)
        .catch((error) => {
          diagnostics?.send(experience?.traceId, 'error', {
            where: 'identify',
            name: String(error?.name || '').slice(0, 24),
            message: String(error?.message || '').slice(0, 120),
          });
          throw error;
        }),
        prepareAudio: trackedPrepareAudio, isAudioReady, canPrepareLocally, cancelIdentify: cancelRecognition,
        onPhase(phase) { metrics.phase(phase); onPhase?.(phase); },
        onCards(cards) { latest = cards; metrics.cards(cards); onCards?.(cards); },
        onEnter,
        signal: controller.signal,
        timeoutMs: options.sceneTimeoutMs || 75000,
        entryTimeoutMs: options.preparationTimeoutMs || 45000,
        recognitionTimeoutMs: options.visionStageTimeoutMs || 45000,
        preparationTimeoutMs: options.postVisionTimeoutMs || 30000,
        itemTimeoutMs: options.wordPreparationTimeoutMs || 10000,
        concurrency: remote ? options.preparationConcurrency || 2 : 1 });
      diagnostics?.send(metrics.traceId, 'cards', {
        total: result.length,
        cards: result.slice(0, 10).map((card) => ({
          japanese: String(card.japanese || '').slice(0, 24),
          reading: String(card.reading || '').slice(0, 24),
          dictionaryStatus: card.dictionaryStatus || '',
          loadState: card.loadState || '',
          loadIssue: card.loadIssue || '',
          needsChoose: Boolean(card.needsChoose),
        })),
      });
      metrics.finish(result, !result.length ? 'empty' : result.every((card) => card.loadState === 'ready') ? 'complete' : 'partial');
      return result;
    } catch (error) {
      metrics.finish(latest, controller.signal.aborted ? 'cancelled' : 'error');
      throw error;
    } finally {
      if (sceneAbort === controller) sceneAbort = undefined;
      if (experience === metrics) experience = undefined;
    }
  }

  async function retryCard(card, onPhase) {
    cancelRetry();
    const controller = new AbortController();
    retryAbort = controller;
    const cancelLookup = () => cancelRecognition();
    let ready = card;
    try {
      return await boundedPreparation(async (signal) => {
        signal.addEventListener('abort', cancelLookup);
        try {
          if (!canSpeakCard(card)) {
            const result = await recheck([card], onPhase);
            ready = result.find((item) => item.id === card.id) || result[0];
            if (ready?.dictionaryStatus === 'skipped') return { ...ready, id: card.id };
            if (!ready || !canSpeakCard(ready)) throw Object.assign(new Error(ready?.pronunciationNote || '词条加载未完成，点选重试。'), { card: ready || card });
          }
          onPhase?.('preparing');
          // Report a successful lexical repair even if its audio subsequently fails.
          await boundedPreparation((child) => prepareAudio(ready, child), signal,
            options.wordPreparationTimeoutMs || 10000, '发音加载超时，点选重试。').catch((error) => {
              if (!error.card) error.card = ready; throw error;
            });
          return { ...ready, id: card.id, loadState: 'ready', loadError: '', loadIssue: '' };
        } finally { signal.removeEventListener('abort', cancelLookup); }
      }, controller.signal, options.retryPreparationTimeoutMs || 35000, '这个词加载超时，点选可重试。');
    } catch (error) {
      if (!error.card && ready && canSpeakCard(ready)) error.card = ready;
      throw error;
    } finally { if (retryAbort === controller) retryAbort = undefined; }
  }

  async function listen(card, onPhase) {
    const text = buildLessonText(card);
    const started = Date.now();
    const playing = () => {
      console.info('[AIUI speech timing]', JSON.stringify({ stage: 'play-requested', elapsedMs: Date.now() - started }));
      onPhase?.('playing');
    };
    if (bailian || options.speechEndpoint) {
      const ticket = generation;
      const abort = new AbortController();
      speechAbort = abort;
      try {
        if (!audioCache.has(pronunciationKey(card))) onPhase?.('preparing');
        const bytes = await boundedPreparation((signal) => prepareAudio(card, signal), abort.signal,
          options.wordPreparationTimeoutMs || 10000, '发音加载超时，点选重试。');
        assertCurrent(ticket);
        await play((audio) => audio.setBuffer(bytes), playing);
      } catch (error) {
        if (ticket !== generation || abort.signal.aborted) throw new Cancelled();
        throw error;
      } finally {
        if (speechAbort === abort) speechAbort = undefined;
      }
      return;
    }
    onPhase?.('preparing');
    return speakOnDevice(text, playing);
  }

  async function startRecording() {
    if (typeof MediaRecorder === 'undefined' || !globalThis.navigator?.mediaDevices?.getUserMedia) {
      throw new Error('当前环境无法录音，请在设备上体验跟读。');
    }
    stopAudio();
    const ticket = generation;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      assertCurrent(ticket);
      microphoneStream = stream;
      const mimeType = ['audio/ogg;codecs=opus', 'audio/wav'].find((type) => MediaRecorder.isTypeSupported(type));
      if (!mimeType) throw new Error('当前设备没有可用的跟读录音格式。');
      const recorder = new MediaRecorder(stream, { mimeType });
      const chunks = [];
      let resolveFinished;
      let rejectFinished;
      let cancelled = false;
      let finished = false;
      const finishedPromise = new Promise((resolve, reject) => { resolveFinished = resolve; rejectFinished = reject; });
      const release = () => {
        stopTracks(stream);
        if (microphoneStream === stream) microphoneStream = undefined;
        if (recorderControl === control) recorderControl = undefined;
      };
      const control = {
        finished: finishedPromise,
        stop() { if (recorder.state !== 'inactive') recorder.stop(); },
        cancel() {
          if (finished) return;
          cancelled = true;
          finished = true;
          try { if (recorder.state !== 'inactive') recorder.stop(); } finally {
            release(); rejectFinished(new Cancelled());
          }
        },
      };
      recorder.ondataavailable = (event) => { if (!cancelled && event.data?.size) chunks.push(event.data); };
      recorder.onerror = () => {
        if (finished) return;
        finished = true;
        try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* Device failure. */ }
        release(); rejectFinished(new Error('录音中断，请重新跟读。'));
      };
      recorder.onstop = async () => {
        if (finished) return;
        finished = true;
        release();
        try {
          assertCurrent(ticket);
          const blob = new Blob(chunks, { type: mimeType });
          if (!blob.size) throw new Error('没有录到声音，请再试一次。');
          if (blob.size > 2 * 1024 * 1024) throw new Error('录音过大，请缩短后重试。');
          resolveFinished({ data: new Uint8Array(await blob.arrayBuffer()), mimeType });
        } catch (error) { rejectFinished(error); }
      };
      recorderControl = control;
      try { recorder.start(250); } catch (error) { release(); throw error; }
      return control;
    } catch (error) { stopTracks(stream); throw error; }
  }

  return { capture, identify, recheck, prepareScene, prepareAudio, isAudioReady, canPrepareLocally, retryCard, listen, startRecording,
    cancel, cancelAudio, cancelRetry, cancelRecognition, cancelScenePreparation, stopAudio,
    // Kept for Page lifecycle compatibility; no image is retained for retries.
    clearPhoto() {},
    dispose() { cancel(); experience?.finish([], 'cancelled'); experience = undefined;
      audioCache.clear(); bailian?.clear(); bundled?.clear(); options.dictionary?.clear?.(); telemetry.dispose(); learner?.dispose(); },
    replay(clip) { return play((audio) => audio.setBuffer(clip.data, clip.mimeType.includes('ogg') ? 'ogg' : undefined)); },
  };
}

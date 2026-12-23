import bailianSpeech from './speech-config.js';

// Public settings. Direct-connect credentials are injected during local build.
export default {
  appVersion: '1.0.0',
  model: '', // Empty: use the vision-capable model configured by AIUI Studio.
  speechProvider: 'bailian', // 'bailian': direct HTTPS; 'host': device host speech.
  bailianSpeech,
  speechEndpoint: '', // Empty: use the glasses host's native AIUI synthesis.
  audioEndpoint: '', // Prebuilt audio pack: https://os.modverify.cn/v1/audio
  lexiconEndpoint: '', // Deterministic resolver: https://os.modverify.cn/v1/resolve
  supplementEndpoint: '', // Independent AI vocabulary and checked audio; never a JMdict identity.
  diagnosticEndpoint: '', // Debug-only telemetry: https://os.modverify.cn/v1/diagnostics
  learnEndpoint: '', // Shared store for confirmed new words: https://os.modverify.cn/v1/learn
  speechVoice: '', // Empty: use the voice configured by the device host.
  speechToken: '', // Optional app access token; NOT the DashScope API key.
  photoMaxBytes: 10 * 1024 * 1024, // Application protection limit, not an official host/model size guarantee.
  modelTimeoutMs: 45000,
  verificationTimeoutMs: 25000,
  recognitionTimeoutMs: 125000, // Vision + verification + one bounded photo-grounded repair.
  recheckTimeoutMs: 85000,
  audioTimeoutMs: 20000,
  preparationTimeoutMs: 45000,
  sceneTimeoutMs: 75000, // Hard stop; enter cards after 45s while bounded preparation finishes.
  visionStageTimeoutMs: 45000,
  postVisionTimeoutMs: 30000, // Fixed once the first vision drafts arrive; never renewed.
  wordPreparationTimeoutMs: 10000,
  retryPreparationTimeoutMs: 35000,
  recordingMaxSeconds: 10,
};

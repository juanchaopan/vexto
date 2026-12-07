export {
  PLAYBACK_URL_SECONDS,
  type PlayableAudio,
  type Playback,
  type SpeechUsageKind,
} from './domain/playback.ts';
export {
  createSpeechServiceClient,
  SPEECH_SERVICE_TIMEOUT_MS,
  SpeechServiceError,
  type SpeechServiceClient,
} from './server/speech-service-client.ts';
export {
  playbackServices,
  preSynthesizeSpeechItems,
  preSynthesizeWordSpeech,
  readySpeechAudio,
  signedPlayback,
  warmUpSpeechService,
  type PlaybackServices,
  type SpeechPreSynthesisItem,
  type SpeechToPlay,
} from './server/speech-playback.ts';

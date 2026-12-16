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
  readyCardSpeechPlaybacks,
  readySpeechAudio,
  signedPlayback,
  warmUpSpeechService,
  type CardSpeechPlayback,
  type CardSpeechTarget,
  type PlaybackServices,
  type ReadyPlaybackServices,
  type SpeechPreSynthesisItem,
  type SpeechToPlay,
} from './server/speech-playback.ts';

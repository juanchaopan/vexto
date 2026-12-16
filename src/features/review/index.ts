// Reviews: Speak, Spell and Translate questions of a member's vocabulary, judging the answers and
// moving each mode's round and due time on, the review counts, and the review screens. Web only.
// The cards and their progress belong to the vocabulary, which this feature reads and writes
// through the vocabulary's index; the vocabulary never imports reviews. Import this index from
// server components and route handlers only.
export { MAX_SPEAK_AUDIO_BYTES } from './domain/speak.ts';
export {
  nextQuestionResult,
  reviewCountsResult,
  speakAnswerResult,
  submitAnswerResult,
  type ReviewAudio,
  type ReviewAudioLookup,
  type ReviewAudioPlayback,
  type ReviewSubmitDependencies,
  type SpeakReviewDependencies,
} from './server/review-api.ts';
export type { CardSpeechTexts } from './server/review-queries.ts';
export { speakRequest, submitRequest } from './server/review-request.ts';
export { ReviewScreen } from './ui/review-screen.tsx';

// Speak review judgment pipeline (.docs/design/rules.md, Speak, and .docs/decisions/0024-speak-judgment.md):
// 1. Transcription with `whisper-1` and a general vocabulary prompt (the current card's lemma and
//    the member's other due Speak cards), so the target is only one candidate among many.
// 2. Blank-transcript check (empty normalized text, empty detected languages or all segments
//    probably silent -> invalid).
// 3. Normalized exact match against the card's accepted forms -> correct with no second AI call.
// 4. Strict US/UK English homophone check via Responses API when the transcript differs in spelling.
import { z } from 'zod';
import {
  DATA_RULE,
  runModelTask,
  runTranscription,
  SHAPE_PROBLEM,
  strictObject,
  verdict,
  type ModelServices,
  type ModelTask,
} from '../../lookup/index.ts';
import {
  baseMimeType,
  extensionForSpeakAudioMime,
  isBlankTranscription,
  isExactSpokenMatch,
  normalizeSpokenText,
} from '../domain/speak.ts';

export type SpeakVerdict = { kind: 'invalid' } | { kind: 'correct' } | { kind: 'incorrect' };

export type SpeakJudgmentInput = {
  ownerId: string;
  cardId: string;
  acceptedForms: readonly string[];
  /** The transcription prompt `Vocabulary: a, b, c`. */
  vocabularyPrompt?: string;
  audio: Uint8Array;
  mimeType: string;
};

const homophoneInstructions = [
  'You judge whether an English speech transcription is an exact homophone of at least one acceptable target word or phrase.',
  'The user message is a JSON object: "heard" is the raw speech-to-text transcript of a learner speaking one target word or phrase, and "acceptable" is the list of acceptable target forms.',
  DATA_RULE,
  'Follow these steps in order before setting "match":',
  '1. Write the standard American or British English IPA pronunciation of "heard" in "heardIpa".',
  '2. Pick the single closest entry from "acceptable" as "bestCandidate" and write its standard American or British English IPA in "candidateIpa". Do not penalize "heard" because other entries in "acceptable" (such as plural or past-tense variants) have extra sounds; matching any one entry in "acceptable" is sufficient.',
  '3. Compare "heardIpa" and "candidateIpa" sound by sound in "reason". Remember English spelling-to-sound rules (for example "ph" = /f/ as in "phishing"/"fishing", and silent letters like "kn" = /n/ in "knight"/"night").',
  '4. Set "match" to true ONLY if "heard" has the exact same pronunciation in standard American or British English as "bestCandidate" (ignoring punctuation, capitalization, hyphens, and spacing). Accept true homophones, homophonous phrases (for example "current"/"currant", "sea"/"see", "flour"/"flower", "night"/"knight", "in vein"/"in vain", "fishing resistant"/"phishing-resistant"), and spoken single-letter or digit homophones (for example "c"/"see", "4"/"four", "2"/"to"). Strictly set "match" to false for minimal pairs or near-homophones differing in any vowel or consonant sound (for example "ship"/"sheep", "see"/"seed", "seed"/"seat", "fission"/"phishing", "resistance"/"resistant", "desert"/"dessert", "advise"/"advice", "lose"/"loose"), truncated words, extra words, or mispronunciations.',
].join('\n');

const homophoneSchema = strictObject({
  heardIpa: { type: 'string' },
  bestCandidate: { type: 'string' },
  candidateIpa: { type: 'string' },
  reason: { type: 'string' },
  match: { type: 'boolean' },
});

const homophoneAnswer = z.strictObject({
  heardIpa: z.string(),
  bestCandidate: z.string(),
  candidateIpa: z.string(),
  reason: z.string(),
  match: z.boolean(),
});

const HOMOPHONE_TEXT_FIELDS = ['heardIpa', 'bestCandidate', 'candidateIpa', 'reason'] as const;

function homophoneProblems(
  answer: z.infer<typeof homophoneAnswer>,
  acceptedForms: readonly string[],
): string[] {
  const problems: string[] = [];
  for (const field of HOMOPHONE_TEXT_FIELDS) {
    if (answer[field].trim().length === 0) {
      problems.push(`${field} must be non-empty`);
    }
  }
  if (
    answer.bestCandidate.trim().length > 0 &&
    !isExactSpokenMatch(answer.bestCandidate, acceptedForms)
  ) {
    problems.push('bestCandidate must be one of the entries in acceptable');
  }
  return problems;
}

function homophoneTask(input: {
  ownerId: string;
  cardId: string;
  heard: string;
  acceptedForms: readonly string[];
}): ModelTask<boolean> {
  return {
    usage: {
      kind: 'speak_homophone',
      ownerId: input.ownerId,
      resourceType: 'card',
      resourceId: input.cardId,
    },
    instructions: homophoneInstructions,
    input: JSON.stringify({ heard: input.heard, acceptable: input.acceptedForms }),
    format: { name: 'homophone_check', schema: homophoneSchema },
    check(answer) {
      const parsed = homophoneAnswer.safeParse(answer);
      if (!parsed.success) {
        return { ok: false, problems: [SHAPE_PROBLEM] };
      }
      return verdict(homophoneProblems(parsed.data, input.acceptedForms), () => parsed.data.match);
    },
  };
}

const MIN_HOMOPHONE_CHAR_LIMIT = 120;

function wordCount(normalized: string): number {
  return normalized === '' ? 0 : normalized.split(' ').length;
}

function isTooLongForHomophone(transcript: string, acceptedForms: readonly string[]): boolean {
  const heard = normalizeSpokenText(transcript);
  let maxAcceptedChars = 0;
  let maxAcceptedWords = 0;
  for (const form of acceptedForms) {
    const normalized = normalizeSpokenText(form);
    if (normalized.length > maxAcceptedChars) {
      maxAcceptedChars = normalized.length;
    }
    const words = wordCount(normalized);
    if (words > maxAcceptedWords) {
      maxAcceptedWords = words;
    }
  }
  return (
    heard.length > Math.max(MIN_HOMOPHONE_CHAR_LIMIT, maxAcceptedChars * 3) ||
    wordCount(heard) > maxAcceptedWords * 3 + 4
  );
}

/** Judges a Speak recording against the card's accepted forms without saving audio. */
export async function judgeSpokenWord(
  services: ModelServices,
  input: SpeakJudgmentInput,
): Promise<SpeakVerdict> {
  const transcription = await runTranscription(services, {
    usage: {
      kind: 'speak_transcribe',
      ownerId: input.ownerId,
      resourceType: 'card',
      resourceId: input.cardId,
    },
    audio: input.audio,
    filename: `recording.${extensionForSpeakAudioMime(input.mimeType)}`,
    mimeType: baseMimeType(input.mimeType),
    prompt: input.vocabularyPrompt,
  });
  if (
    isBlankTranscription(transcription.text, transcription.languages, transcription.noSpeechProbs)
  ) {
    return { kind: 'invalid' };
  }
  if (isExactSpokenMatch(transcription.text, input.acceptedForms)) {
    return { kind: 'correct' };
  }
  if (isTooLongForHomophone(transcription.text, input.acceptedForms)) {
    return { kind: 'incorrect' };
  }
  const matched = await runModelTask(
    services,
    homophoneTask({
      ownerId: input.ownerId,
      cardId: input.cardId,
      heard: transcription.text,
      acceptedForms: input.acceptedForms,
    }),
  );
  return { kind: matched ? 'correct' : 'incorrect' };
}

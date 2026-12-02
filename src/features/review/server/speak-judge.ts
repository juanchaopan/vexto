// Speak review judgment pipeline (.docs/design/rules.md, Speak, and .docs/decisions/0024-speak-judgment.md):
// 1. Blind transcription without supplying the target word, eliminating target-induced hallucination.
// 2. Blank-transcript check (empty normalized text or empty detected languages -> invalid).
// 3. Normalized exact match against the card's accepted forms -> correct with no second AI call.
// 4. Strict US/UK English homophone check via Responses API when the transcript differs in spelling.
import { z } from 'zod';
import {
  DATA_RULE,
  runModelTask,
  runTranscription,
  SHAPE_PROBLEM,
  strictObject,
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
  audio: Uint8Array;
  mimeType: string;
};

const homophoneInstructions = [
  'You judge whether an English speech transcription is an exact homophone of an acceptable target word or phrase.',
  'The user message is a JSON object: "heard" is the raw speech-to-text transcript of a learner speaking one target word or phrase, and "acceptable" is the list of acceptable target forms.',
  DATA_RULE,
  'Answer with "match" (boolean) and "reason" (brief English explanation):',
  '- Set "match" to true ONLY when "heard" has the exact same pronunciation in standard American or British English as at least one entry in "acceptable" (ignoring punctuation, capitalization, and spacing differences).',
  '- Accept true homophones and homophonous phrases (for example "current"/"currant", "sea"/"see", "flour"/"flower", "night"/"knight", "in vein"/"in vain") as well as spoken single-letter or digit homophones (for example "c"/"see", "4"/"four", "2"/"to").',
  '- Strictly set "match" to false for minimal pairs and near-homophones that differ in any vowel or consonant sound (for example "ship"/"sheep", "see"/"seed", "seed"/"seat", "desert"/"dessert"), for truncated or incomplete words, for extra words, and for mispronunciations.',
].join('\n');

const homophoneSchema = strictObject({
  match: { type: 'boolean' },
  reason: { type: 'string' },
});

const homophoneAnswer = z.strictObject({
  match: z.boolean(),
  reason: z.string().trim().min(1),
});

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
      return { ok: true, value: parsed.data.match };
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
  });
  if (isBlankTranscription(transcription.text, transcription.languages)) {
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

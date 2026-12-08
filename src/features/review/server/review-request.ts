// The requests of the review endpoints (.docs/design/interfaces.md, 复习): the mode of
// `GET /api/review/next`, the JSON body of `POST /api/review/submit` (Spell and Translate), and
// the multipart form of `POST /api/review/speak` (Speak). A Spell answer is text of at most 80
// characters with something in it; a Translate answer names an option by its ID; a Speak
// submission carries operationId, cardId and an optional non-empty whitelisted audio file up to
// 1 MiB (omitting audio submits an empty answer). Extra or repeated fields are invalid input.
import { z } from 'zod';
import { ApiError } from '../../../lib/api/errors.ts';
import { databaseText, parseInput, queryObject } from '../../../lib/api/route.ts';
import { REVIEWABLE_MODES, type ReviewableMode } from '../domain/schedule.ts';
import { baseMimeType, isAllowedSpeakAudioMime, MAX_SPEAK_AUDIO_BYTES } from '../domain/speak.ts';
import { SPELL_ANSWER_MAX_LENGTH } from '../domain/spelling.ts';

const id = z.uuid();

const modeParams = z.strictObject({ mode: z.enum(REVIEWABLE_MODES) });

/** The mode of a next-question request; anything but one `mode` parameter is invalid input. */
export function nextQuestionRequest(params: URLSearchParams): ReviewableMode {
  return parseInput(modeParams, queryObject(params)).mode;
}

// An answer of only spaces is no answer.
const spelling = databaseText(SPELL_ANSWER_MAX_LENGTH).refine(
  (text) => text.trim() !== '',
  'must not be empty',
);

export const submitRequest = z.discriminatedUnion('mode', [
  z.strictObject({
    operationId: id,
    cardId: id,
    mode: z.literal('spell'),
    answer: z.strictObject({ text: spelling }),
  }),
  z.strictObject({
    operationId: id,
    cardId: id,
    mode: z.literal('translate'),
    answer: z.strictObject({ optionId: id }),
  }),
]);

export type SubmitRequest = z.infer<typeof submitRequest>;

export type SpeakRequest =
  | {
      operationId: string;
      cardId: string;
      audio: Buffer;
      mimeType: string;
    }
  | {
      operationId: string;
      cardId: string;
      audio: null;
      mimeType: null;
    };

const SPEAK_FIELDS = new Set(['operationId', 'cardId', 'audio']);
const speakIds = z.strictObject({ operationId: id, cardId: id });
const invalid = (message: string) => new ApiError('INVALID_INPUT', message);

function readSpeakFields(formData: FormData): Map<string, FormDataEntryValue> {
  const fields = new Map<string, FormDataEntryValue>();
  for (const [key, value] of formData.entries()) {
    if (!SPEAK_FIELDS.has(key)) {
      throw invalid(`The form field ${key} is not allowed.`);
    }
    if (fields.has(key)) {
      throw invalid(`The form field ${key} is given more than once.`);
    }
    fields.set(key, value);
  }
  if (!fields.has('operationId') || !fields.has('cardId')) {
    throw invalid('operationId and cardId are required.');
  }
  return fields;
}

async function readSpeakAudio(
  entry: FormDataEntryValue,
): Promise<{ audio: Buffer; mimeType: string }> {
  if (!(entry instanceof File)) {
    throw invalid('audio must be an uploaded file.');
  }
  if (entry.size <= 0 || entry.size > MAX_SPEAK_AUDIO_BYTES) {
    throw invalid(`audio must be between 1 byte and ${MAX_SPEAK_AUDIO_BYTES} bytes.`);
  }
  if (!isAllowedSpeakAudioMime(entry.type)) {
    throw invalid('audio has an unsupported MIME type.');
  }
  const audio = Buffer.from(await entry.arrayBuffer());
  if (audio.byteLength <= 0 || audio.byteLength > MAX_SPEAK_AUDIO_BYTES) {
    throw invalid(`audio must be between 1 byte and ${MAX_SPEAK_AUDIO_BYTES} bytes.`);
  }
  return { audio, mimeType: baseMimeType(entry.type) };
}

/**
 * Validates a `POST /api/review/speak` multipart form and reads its optional audio bytes into
 * memory. Omitting `audio` represents an empty Speak submission.
 */
export async function speakRequest(formData: FormData): Promise<SpeakRequest> {
  const fields = readSpeakFields(formData);
  const ids = parseInput(speakIds, {
    operationId: fields.get('operationId'),
    cardId: fields.get('cardId'),
  });
  const audioEntry = fields.get('audio');
  if (audioEntry === undefined) {
    return { operationId: ids.operationId, cardId: ids.cardId, audio: null, mimeType: null };
  }
  const { audio, mimeType } = await readSpeakAudio(audioEntry);
  return { operationId: ids.operationId, cardId: ids.cardId, audio, mimeType };
}

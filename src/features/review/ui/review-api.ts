'use client';

// The browser side of the review endpoints (.docs/design/interfaces.md, 复习): the next question of
// a mode and submitting an answer (JSON for Spell and Translate, multipart/form-data for Speak).
// Each submit carries the operationId of the person's action: Retry sends the same one with the
// same answer or recording again, while a changed answer or re-recording is a new operation. A
// submit is a write, so an access error is answered by the rule every write shares.
import type { QueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { writeRequest } from '../../../lib/api/access-handling.ts';
import { apiRequest, dataBody, isoTime } from '../../../lib/api/client.ts';
import type { ReviewableMode } from '../domain/schedule.ts';
import { extensionForSpeakAudioMime, isAllowedSpeakAudioMime } from '../domain/speak.ts';

const segmentSchema = z.union([
  z.object({ start: z.number().int(), text: z.string() }),
  z.object({ gap: z.literal(true) }),
]);

const head = { cardId: z.string(), nextRound: z.number().int(), pos: z.string() };

const speakSchema = z.object({
  ...head,
  mode: z.literal('speak'),
  meaningZh: z.string(),
  examples: z.array(z.object({ id: z.string(), segments: z.array(segmentSchema) })).min(1),
});

const spellSchema = z.object({
  ...head,
  mode: z.literal('spell'),
  meaningZh: z.string(),
  examples: z.array(z.object({ id: z.string(), segments: z.array(segmentSchema) })),
});

const optionSchema = z.object({ id: z.string(), pos: z.string(), meaningZh: z.string() });

const translateSchema = z.object({
  ...head,
  mode: z.literal('translate'),
  lemma: z.string(),
  examples: z.array(z.object({ id: z.string(), text: z.string() })),
  options: z.array(optionSchema),
});

const questionSchema = z.discriminatedUnion('mode', [speakSchema, spellSchema, translateSchema]);

export type SpeakQuestion = z.infer<typeof speakSchema>;
export type SpellQuestion = z.infer<typeof spellSchema>;
export type TranslateQuestion = z.infer<typeof translateSchema>;
export type Question = z.infer<typeof questionSchema>;
export type TranslateOption = z.infer<typeof optionSchema>;

const nextSchema = z.object({ question: questionSchema.nullable(), nextDueAt: isoTime.nullable() });

export type NextQuestion = z.infer<typeof nextSchema>;

const audioPlaybackSchema = z.object({
  url: z.string().min(1),
  expiresAt: z.string(),
  durationMs: z.number(),
});

const reviewAudioSchema = z.object({
  word: audioPlaybackSchema.optional(),
  examples: z.record(z.string(), audioPlaybackSchema).optional(),
});

const resultSchema = z.object({
  result: z.enum(['correct', 'incorrect']),
  answer: z.string(),
  round: z.number().int(),
  dueAt: isoTime.nullable(),
  audio: reviewAudioSchema.optional(),
  /** Speak only: the plain text of the question's examples, restored once the answer is judged. */
  examples: z.array(z.object({ id: z.string(), text: z.string() })).optional(),
});

export type ReviewAudioPlayback = z.infer<typeof audioPlaybackSchema>;
export type ReviewAudio = z.infer<typeof reviewAudioSchema>;
export type SubmitResult = z.infer<typeof resultSchema>;

const speakResultSchema = resultSchema.extend({
  // Receipts stored before examples were added replay without them.
  examples: z.array(z.object({ id: z.string(), text: z.string() })).optional(),
});

const speakOutcomeSchema = z.union([z.object({ result: z.literal('invalid') }), speakResultSchema]);

export type SpeakOutcome = z.infer<typeof speakOutcomeSchema>;

export type Answer = { text: string } | { optionId: string | null };

export const nextQuestionKey = (mode: ReviewableMode, visit: number) =>
  ['review', 'next', mode, visit] as const;

/** `GET /api/review/next?mode=…`. */
export async function requestNextQuestion(
  mode: ReviewableMode,
  signal?: AbortSignal,
): Promise<NextQuestion> {
  const { data } = await apiRequest(`/api/review/next?mode=${mode}`, dataBody(nextSchema), {
    signal,
  });
  return data;
}

export type Submission = {
  operationId: string;
  cardId: string;
  mode: 'spell' | 'translate';
  answer: Answer;
};

export type SpeakSubmission = {
  operationId: string;
  cardId: string;
  audio: Blob | null;
  mimeType: string | null;
};

export type SentSubmission = Submission | ({ mode: 'speak' } & SpeakSubmission);

/** `POST /api/review/submit`. */
export async function requestSubmit(
  queryClient: QueryClient,
  submission: Submission,
): Promise<SubmitResult> {
  const { data } = await writeRequest(queryClient, '/api/review/submit', dataBody(resultSchema), {
    method: 'POST',
    body: submission,
  });
  return data;
}

function speakFilename(mimeType: string): string {
  const extension = isAllowedSpeakAudioMime(mimeType)
    ? extensionForSpeakAudioMime(mimeType)
    : 'webm';
  return `answer.${extension}`;
}

/** `POST /api/review/speak`. */
export async function submitSpeakAnswer(
  queryClient: QueryClient,
  submission: SpeakSubmission,
): Promise<SpeakOutcome> {
  const form = new FormData();
  form.append('operationId', submission.operationId);
  form.append('cardId', submission.cardId);
  if (submission.audio !== null) {
    const mimeType = submission.mimeType || submission.audio.type || 'audio/webm';
    form.append('audio', new File([submission.audio], speakFilename(mimeType), { type: mimeType }));
  }
  const { data } = await writeRequest(
    queryClient,
    '/api/review/speak',
    dataBody(speakOutcomeSchema),
    { method: 'POST', body: form },
  );
  return data;
}

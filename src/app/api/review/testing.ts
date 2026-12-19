// Requests to the review endpoints the way a browser sends them, for the integration and security
// tests of the reviews. Only test files import this module.
import { randomUUID } from 'node:crypto';
import { jsonRequest, readSuccess } from '../../../lib/api/testing.ts';
import { GET as getCounts } from './counts/route.ts';
import { GET as getNext } from './next/route.ts';
import { POST as postSpeak } from './speak/route.ts';
import { POST as postSubmit } from './submit/route.ts';

export type ModeCounts = { due: number; new: number };
export type Counts = { speak: ModeCounts; spell: ModeCounts; translate: ModeCounts };

export type Segment = { start: number; text: string } | { gap: true };

export type QuestionBody = {
  cardId: string;
  mode: string;
  nextRound: number;
  pos: string;
  meaningZh?: string;
  lemma?: string;
  examples?: { id: string; segments?: Segment[]; text?: string }[];
  options?: { id: string; pos: string; meaningZh: string }[];
};

export type NextBody = { question: QuestionBody | null; nextDueAt: string | null };

export type PlaybackBody = {
  url: string;
  expiresAt: string;
  durationMs: number;
};

export type ReviewAudioBody = {
  word?: PlaybackBody;
  examples?: Record<string, PlaybackBody>;
};

export type SubmitBody = {
  result: 'correct' | 'incorrect';
  answer: string;
  round: number;
  dueAt: string | null;
  audio?: ReviewAudioBody;
};

/** A Speak verdict also gives the card's examples in full. */
export type SpeakVerdictBody = SubmitBody & { examples: { id: string; text: string }[] };

export type SpeakBody = SpeakVerdictBody | { result: 'invalid' };

export function countsRequest(): Promise<Response> {
  return getCounts();
}

export function nextRequest(query: string): Promise<Response> {
  return getNext(new Request(`http://localhost:3000/api/review/next?${query}`));
}

export function submitRequest(body: unknown): Promise<Response> {
  return postSubmit(jsonRequest('/api/review/submit', body));
}

export function speakMultipart(
  cardId: string,
  options: {
    operationId?: string;
    bytes?: Uint8Array<ArrayBuffer>;
    mimeType?: string;
    fileName?: string;
    omitAudio?: boolean;
  } = {},
): FormData {
  const form = new FormData();
  form.append('operationId', options.operationId ?? randomUUID());
  form.append('cardId', cardId);
  if (!options.omitAudio) {
    form.append(
      'audio',
      new File([options.bytes ?? new Uint8Array([1, 2, 3, 4])], options.fileName ?? 'clip.webm', {
        type: options.mimeType ?? 'audio/webm;codecs=opus',
      }),
    );
  }
  return form;
}

export function speakUploadRequest(body: FormData | Request): Promise<Response> {
  const request =
    body instanceof Request
      ? body
      : new Request('http://localhost:3000/api/review/speak', { method: 'POST', body });
  return postSpeak(request);
}

export async function readCounts(): Promise<Counts> {
  return ((await readSuccess(await countsRequest())) as { data: Counts }).data;
}

export async function readNext(mode: string): Promise<NextBody> {
  return ((await readSuccess(await nextRequest(`mode=${mode}`))) as { data: NextBody }).data;
}

/** The body of a Spell answer. */
export function spelling(cardId: string, text: string, operationId = randomUUID()) {
  return { operationId, cardId, mode: 'spell', answer: { text } };
}

/** The body of a Translate answer. */
export function choice(cardId: string, optionId: string | null, operationId = randomUUID()) {
  return { operationId, cardId, mode: 'translate', answer: { optionId } };
}

export async function readSubmit(body: unknown): Promise<SubmitBody> {
  return ((await readSuccess(await submitRequest(body))) as { data: SubmitBody }).data;
}

export async function readSpeak(body: FormData): Promise<SpeakBody> {
  return ((await readSuccess(await speakUploadRequest(body))) as { data: SpeakBody }).data;
}

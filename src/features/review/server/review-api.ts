// The review endpoints (.docs/design/interfaces.md, 复习): the counts, the next question of a
// mode, submitting a Spell or Translate answer, and submitting a Speak recording or empty answer.
//
// The next question is read in one read-only snapshot, so the card chosen is the card shown even
// while another device deletes or answers it. Spell, Translate and empty Speak submissions commit
// in one transaction with an operation receipt: lock the progress row, verify with database time
// that the question is still open, judge the answer against the card as it is now, and move the
// round and due time on. Recorded Speak submissions keep external OpenAI calls (transcription
// with a vocabulary prompt and optional homophone check) outside any database transaction: check operation
// receipts and pre-check card/progress first, run the AI pipeline, return invalid immediately with
// no receipt or progress update, and commit valid verdicts in a short locked transaction with
// operation-receipt deduplication. A Speak verdict also carries the card's examples in full, in
// order, stored in the receipt so a replay returns the same ones; the Speak question shows them
// cut out until then.
import { ApiError } from '../../../lib/api/errors.ts';
import { dataResult, type ApiResult } from '../../../lib/api/responses.ts';
import { getDatabase, inTransaction, type Transaction } from '../../../lib/db/client.ts';
import {
  findOperationResult,
  runOperation,
  type Operation,
} from '../../../lib/db/operation-receipts.ts';
import { sha256Hex } from '../../../lib/digest.ts';
import { errorFields, log } from '../../../lib/log.ts';
import { modelServices, type ModelServices, type RequestMember } from '../../lookup/index.ts';
import { dueAfter, isAnswerable, stepAfter, type ReviewableMode } from '../domain/schedule.ts';
import { isAcceptedSpelling } from '../domain/spelling.ts';
import {
  cardSpeechTexts,
  holdProgress,
  moveProgress,
  nextCardId,
  nextDueAt,
  readProgress,
  reviewCounts,
  translationOptions,
  type CardSpeechTexts,
  type HeldProgress,
} from './review-queries.ts';
import { cardExamples } from '../../vocabulary/index.ts';
import { questionOf } from './review-questions.ts';
import { nextQuestionRequest, type SpeakRequest, type SubmitRequest } from './review-request.ts';
import { judgeSpokenWord } from './speak-judge.ts';
import { speakVocabularyPrompt } from './speak-vocabulary.ts';

const cardNotFound = () => new ApiError('NOT_FOUND', 'The card was not found.');
const closedQuestion = () =>
  new ApiError('CONFLICT', 'The question is not due, is complete or was answered elsewhere.');
const changedOptions = () =>
  new ApiError('CONFLICT', 'The card has other options than the question that was shown.');

/** `GET /api/review/counts`: due and new questions of Speak, Spell and Translate. */
export async function reviewCountsResult(
  ownerId: string,
  executor = getDatabase(),
): Promise<ApiResult> {
  return dataResult(await reviewCounts(executor, ownerId));
}

/** `GET /api/review/next`: the mode's next question, or none and when the next falls due. */
export async function nextQuestionResult(
  ownerId: string,
  params: URLSearchParams,
): Promise<ApiResult> {
  const mode = nextQuestionRequest(params);
  return getDatabase().transaction(
    async (tx) => {
      const cardId = await nextCardId(tx, ownerId, mode);
      const question = cardId ? await questionOf(tx, ownerId, cardId, mode) : undefined;
      if (question) {
        return dataResult({ question, nextDueAt: null });
      }
      const dueAt = await nextDueAt(tx, ownerId, mode);
      return dataResult({ question: null, nextDueAt: dueAt?.toISOString() ?? null });
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

type Verdict = { correct: boolean; answer: string };

/**
 * Judges a Translate answer. A null option ID is an empty submission and is judged incorrect
 * directly. A non-null option ID the card does not have belongs to a question shown before the
 * card was replaced, whose options are new, so the card changed meanwhile.
 */
async function judgeChoice(
  tx: Transaction,
  cardId: string,
  optionId: string | null,
): Promise<Verdict> {
  const set = await translationOptions(tx, cardId);
  const right = set?.options.find((option) => option.id === set.correctOptionId);
  if (!set || !right) {
    throw cardNotFound();
  }
  if (optionId === null) {
    return { correct: false, answer: right.meaningZh };
  }
  if (!set.options.some((option) => option.id === optionId)) {
    throw changedOptions();
  }
  return { correct: optionId === right.id, answer: right.meaningZh };
}

async function commitAnswer(
  tx: Transaction,
  ownerId: string,
  cardId: string,
  mode: ReviewableMode,
  resolveVerdict: (progress: HeldProgress) => Promise<Verdict> | Verdict,
  extraData?: (tx: Transaction) => Promise<Record<string, unknown>>,
): Promise<ApiResult> {
  const progress = await holdProgress(tx, ownerId, cardId, mode);
  if (!progress) {
    throw cardNotFound();
  }
  if (!isAnswerable(progress, progress.now)) {
    throw closedQuestion();
  }
  const verdict = await resolveVerdict(progress);
  const step = stepAfter(progress.round, verdict.correct);
  const dueAt = dueAfter(progress.now, step.wait);
  await moveProgress(tx, ownerId, cardId, mode, { round: step.round, dueAt });
  return dataResult({
    result: verdict.correct ? 'correct' : 'incorrect',
    answer: verdict.answer,
    round: step.round,
    dueAt: dueAt?.toISOString() ?? null,
    ...(await extraData?.(tx)),
  });
}

export type ReviewAudioPlayback = {
  url: string;
  expiresAt: string;
  durationMs: number;
};

export type ReviewAudio = {
  word?: ReviewAudioPlayback;
  examples?: Record<string, ReviewAudioPlayback>;
};

export type ReviewAudioLookup = (target: CardSpeechTexts) => Promise<ReviewAudio | undefined>;

export type ReviewSubmitDependencies = {
  readyCardAudio?: ReviewAudioLookup;
};

export type SpeakReviewDependencies = {
  models?: ModelServices;
  readyCardAudio?: ReviewAudioLookup;
};

function isVerdictEnvelope(
  body: unknown,
): body is { data: Record<string, unknown> & { result: 'correct' | 'incorrect' } } {
  if (typeof body !== 'object' || body === null || !('data' in body)) {
    return false;
  }
  const data = (body as { data: unknown }).data;
  if (typeof data !== 'object' || data === null) {
    return false;
  }
  const verdict = (data as { result?: unknown }).result;
  return verdict === 'correct' || verdict === 'incorrect';
}

function hasAnyAudio(audio: ReviewAudio | undefined): audio is ReviewAudio {
  if (!audio) {
    return false;
  }
  return Boolean(audio.word || (audio.examples && Object.keys(audio.examples).length > 0));
}

/**
 * Attaches freshly presigned ready audio to a 200 Speak/Spell verdict outside any database
 * transaction and without mutating the operation receipt payload. Any lookup or signing error is
 * logged without card text and silently omitted so the verdict always succeeds.
 */
async function withReadyCardAudio(
  result: ApiResult,
  ownerId: string,
  cardId: string,
  readyCardAudio: ReviewAudioLookup | undefined,
): Promise<ApiResult> {
  if (!readyCardAudio || result.status !== 200 || !isVerdictEnvelope(result.body)) {
    return result;
  }
  try {
    const texts = await cardSpeechTexts(getDatabase(), ownerId, cardId);
    if (!texts) {
      return result;
    }
    const audio = await readyCardAudio(texts);
    if (!hasAnyAudio(audio)) {
      return result;
    }
    return {
      status: result.status,
      body: {
        ...result.body,
        data: {
          ...result.body.data,
          audio,
        },
      },
    };
  } catch (error) {
    log('WARNING', 'Attaching ready review audio failed.', {
      cardId,
      ...errorFields(error),
    });
    return result;
  }
}

/** `POST /api/review/submit` for the member. */
export async function submitAnswerResult(
  member: RequestMember,
  body: SubmitRequest,
  dependencies?: ReviewSubmitDependencies,
): Promise<ApiResult> {
  const { ownerId, requestId } = member;
  const optionId = body.mode === 'translate' ? (body.answer.optionId?.toLowerCase() ?? null) : null;
  const operation: Operation = {
    ownerId,
    operationId: body.operationId,
    kind: 'review.submit',
    request: {
      cardId: body.cardId.toLowerCase(),
      mode: body.mode,
      answer: body.mode === 'spell' ? body.answer : { optionId },
    },
  };
  const result = await inTransaction((tx) =>
    runOperation(tx, { ...operation, requestId }, (work) =>
      commitAnswer(work, ownerId, body.cardId, body.mode, (progress) =>
        body.mode === 'spell'
          ? {
              correct: isAcceptedSpelling(body.answer.text, progress.acceptedForms),
              answer: progress.lemma,
            }
          : judgeChoice(work, body.cardId, optionId),
      ),
    ),
  );
  if (body.mode !== 'spell') {
    return result;
  }
  return withReadyCardAudio(result, ownerId, body.cardId, dependencies?.readyCardAudio);
}

function commitSpeakAnswer(
  member: RequestMember,
  operation: Operation,
  cardId: string,
  correct: boolean,
): Promise<ApiResult> {
  return inTransaction((tx) =>
    runOperation(tx, { ...operation, requestId: member.requestId }, (work) =>
      commitAnswer(
        work,
        member.ownerId,
        cardId,
        'speak',
        (latest) => ({ correct, answer: latest.lemma }),
        async (tx) => ({
          examples: (await cardExamples(tx, cardId)).map((example) => ({
            id: example.id,
            text: example.text,
          })),
        }),
      ),
    ),
  );
}

async function recordedSpeakResult(
  member: RequestMember,
  body: Extract<SpeakRequest, { audio: Uint8Array }>,
  operation: Operation,
  models: ModelServices,
): Promise<ApiResult> {
  const database = getDatabase();
  const replayed = await findOperationResult(database, operation);
  if (replayed) {
    return replayed;
  }
  const progress = await readProgress(database, member.ownerId, body.cardId, 'speak');
  if (!progress) {
    throw cardNotFound();
  }
  if (!isAnswerable(progress, progress.now)) {
    throw closedQuestion();
  }
  // Read-only and outside any transaction, like the AI calls that follow.
  const vocabularyPrompt = await speakVocabularyPrompt(database, member.ownerId, progress.lemma);
  const verdict = await judgeSpokenWord(models, {
    ownerId: member.ownerId,
    cardId: body.cardId,
    acceptedForms: progress.acceptedForms,
    vocabularyPrompt,
    audio: body.audio,
    mimeType: body.mimeType,
  });
  if (verdict.kind === 'invalid') {
    return dataResult({ result: 'invalid' });
  }
  return commitSpeakAnswer(member, operation, body.cardId, verdict.kind === 'correct');
}

/** `POST /api/review/speak` for the member. */
export async function speakAnswerResult(
  member: RequestMember,
  body: SpeakRequest,
  dependencies?: SpeakReviewDependencies,
): Promise<ApiResult> {
  const operation: Operation = {
    ownerId: member.ownerId,
    operationId: body.operationId,
    kind: 'review.submit',
    request: {
      cardId: body.cardId.toLowerCase(),
      mode: 'speak',
      audioSha256: body.audio ? sha256Hex(body.audio) : null,
    },
  };
  const result =
    body.audio === null
      ? await commitSpeakAnswer(member, operation, body.cardId, false)
      : await recordedSpeakResult(member, body, operation, dependencies?.models ?? modelServices());
  return withReadyCardAudio(result, member.ownerId, body.cardId, dependencies?.readyCardAudio);
}

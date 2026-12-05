import { handleMemberRequest } from '../../../../../../../features/account/index.ts';
import {
  grammarSentencePath,
  sentenceGrammarResult,
} from '../../../../../../../features/grammar/index.ts';

// Getting a sentence's grammar analysis has no request body; whatever a request sends is ignored.
export function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string; index: string }> },
): Promise<Response> {
  return handleMemberRequest(async ({ member, requestId }) =>
    sentenceGrammarResult({ ownerId: member.id, requestId }, grammarSentencePath(await params)),
  );
}

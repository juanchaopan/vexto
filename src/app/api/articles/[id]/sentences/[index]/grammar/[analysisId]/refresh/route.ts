import { handleMemberRequest } from '../../../../../../../../../features/account/index.ts';
import {
  grammarRefreshPath,
  refreshGrammarRequest,
  refreshSentenceGrammarResult,
} from '../../../../../../../../../features/grammar/index.ts';
import { readJsonBody } from '../../../../../../../../../lib/api/route.ts';

// The member is checked first, then the path's IDs and sentence index, then the body.
export function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; index: string; analysisId: string }> },
): Promise<Response> {
  return handleMemberRequest(async ({ member, requestId }) => {
    const target = grammarRefreshPath(await params);
    const { operationId } = await readJsonBody(request, refreshGrammarRequest);
    return refreshSentenceGrammarResult(
      { ownerId: member.id, requestId },
      { ...target, operationId },
    );
  });
}

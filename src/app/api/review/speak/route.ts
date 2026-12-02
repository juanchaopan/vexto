import { handleMemberRequest } from '../../../../features/account/index.ts';
import { speakAnswerResult, speakRequest } from '../../../../features/review/index.ts';
import { readMultipartBody } from '../../../../lib/api/route.ts';

// The member is checked before the body is read.
export function POST(request: Request): Promise<Response> {
  return handleMemberRequest(async ({ member, requestId }) =>
    speakAnswerResult(
      { ownerId: member.id, requestId },
      await speakRequest(await readMultipartBody(request)),
    ),
  );
}

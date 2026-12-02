import { handleMemberRequest } from '../../../../features/account/index.ts';
import { speakAnswerResult, speakRequest } from '../../../../features/review/index.ts';
import { ApiError } from '../../../../lib/api/errors.ts';

async function readMultipartBody(request: Request): Promise<FormData> {
  const contentType = request.headers.get('content-type') ?? '';
  if (contentType.split(';', 1)[0].trim().toLowerCase() !== 'multipart/form-data') {
    throw new ApiError('INVALID_INPUT', 'The request body must be multipart/form-data.');
  }
  try {
    return await request.formData();
  } catch {
    throw new ApiError('INVALID_INPUT', 'The request body must be multipart/form-data.');
  }
}

// The member is checked before the body is read.
export function POST(request: Request): Promise<Response> {
  return handleMemberRequest(async ({ member, requestId }) =>
    speakAnswerResult(
      { ownerId: member.id, requestId },
      await speakRequest(await readMultipartBody(request)),
    ),
  );
}

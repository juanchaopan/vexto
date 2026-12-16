import { handleMemberRequest } from '../../../../features/account/index.ts';
import { readyCardSpeechPlaybacks } from '../../../../features/playback/index.ts';
import {
  MAX_SPEAK_AUDIO_BYTES,
  speakAnswerResult,
  speakRequest,
} from '../../../../features/review/index.ts';
import { readMultipartBody } from '../../../../lib/api/route.ts';

const MAX_SPEAK_MULTIPART_BYTES = MAX_SPEAK_AUDIO_BYTES + 64 * 1024;

// The member is checked before the body is read. Read-only card audio lookup and signing is
// injected here so review stays decoupled from playback.
export function POST(request: Request): Promise<Response> {
  return handleMemberRequest(async ({ member, requestId }) =>
    speakAnswerResult(
      { ownerId: member.id, requestId },
      await speakRequest(await readMultipartBody(request, MAX_SPEAK_MULTIPART_BYTES)),
      { readyCardAudio: (target) => readyCardSpeechPlaybacks(target) },
    ),
  );
}

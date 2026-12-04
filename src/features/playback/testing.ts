// Test kit for code that plays word and example speech. Only test files import this module.
//
// - speechServiceDouble(): MSW in front of the network, answering `GET /health` and
//   `POST /synthesize` at TEST_SPEECH_SERVICE_URL like vexto-tts does, failing or delaying as a
//   test tells it, and recording every request. Point the code at it with
//   `vi.stubEnv('TTS_SERVICE_URL', ...)` before the first request of the test file; the federation
//   values stay unset, as on a development machine, so no identity token is fetched. Expose
//   `handlers` so a test that already runs another MSW server (such as openAiDouble) can mount
//   both sets of handlers on one server.
// - stubSpeechService(): a SpeechServiceClient for tests that call the flow directly.
import { delay, http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import type { SpeechAnswer, SpeechRequest } from '../audio/index.ts';
import type { SpeechServiceClient } from './server/speech-service-client.ts';

export const TEST_SPEECH_SERVICE_URL = 'http://tts.test';

/** The answer vexto-tts would give: 40 ms of audio per character at 4 bytes a millisecond. */
export function speechAnswerFor(request: SpeechRequest): SpeechAnswer {
  const durationMs = request.text.length * 40;
  return { key: request.key, byteSize: durationMs * 4, durationMs, usage: { cpuMs: 75 } };
}

export type SpeechServiceMode = 'answer' | 'refuse' | 'slow' | 'network-error';

async function modeFailure(active: SpeechServiceMode): Promise<Response | null> {
  if (active === 'network-error') {
    return HttpResponse.error();
  }
  if (active === 'refuse') {
    return HttpResponse.json(
      { error: { code: 'UNAVAILABLE', message: 'The test service failed.', retryable: true } },
      { status: 503 },
    );
  }
  if (active === 'slow') {
    await delay(200);
  }
  return null;
}

export function speechServiceDouble() {
  const requests: { body: SpeechRequest; authorization: string | null }[] = [];
  const healthRequests: { authorization: string | null }[] = [];
  let mode: SpeechServiceMode = 'answer';
  let healthMode: SpeechServiceMode | null = null;
  const handlers = [
    http.get(`${TEST_SPEECH_SERVICE_URL}/health`, async ({ request }) => {
      healthRequests.push({ authorization: request.headers.get('authorization') });
      return (
        (await modeFailure(healthMode ?? mode)) ??
        HttpResponse.json({ status: 'ok', service: 'vexto-tts' })
      );
    }),
    http.post(`${TEST_SPEECH_SERVICE_URL}/synthesize`, async ({ request }) => {
      const body = (await request.json()) as SpeechRequest;
      requests.push({ body, authorization: request.headers.get('authorization') });
      return (await modeFailure(mode)) ?? HttpResponse.json(speechAnswerFor(body));
    }),
  ];
  const server = setupServer(...handlers);
  return {
    server,
    handlers,
    requests,
    healthRequests,
    /** How the service answers from now on. */
    answerWith(next: SpeechServiceMode) {
      mode = next;
    },
    /** Overrides how `GET /health` answers; pass null to follow `answerWith`. */
    answerHealthWith(next: SpeechServiceMode | null) {
      healthMode = next;
    },
    /** Forgets recorded requests and restores the default healthy answers. */
    reset() {
      requests.length = 0;
      healthRequests.length = 0;
      mode = 'answer';
      healthMode = null;
    },
  };
}

/** A client that answers every request as the speech service would, or throws `failure`. */
export function stubSpeechService(failure?: Error): SpeechServiceClient & {
  requests: SpeechRequest[];
  warmUpCount: number;
} {
  const requests: SpeechRequest[] = [];
  const client: SpeechServiceClient & {
    requests: SpeechRequest[];
    warmUpCount: number;
  } = {
    requests,
    warmUpCount: 0,
    async warmUp() {
      client.warmUpCount += 1;
      if (failure) {
        throw failure;
      }
    },
    async synthesize(request) {
      requests.push(request);
      if (failure) {
        throw failure;
      }
      return speechAnswerFor(request);
    },
  };
  return client;
}

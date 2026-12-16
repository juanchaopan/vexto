import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { speechConfig } from '../../../lib/config/speech-config.ts';
import { IMMUTABLE_AUDIO_CACHE_CONTROL } from '../../../lib/storage/object-storage.ts';
import { memoryObjectStorage } from '../../../lib/storage/testing.ts';
import { SMOKE_OBJECT_KEY } from '../../audio/index.ts';
import { mp3Encoder, toneEngine } from '../testing.ts';
import { createSynthesisService } from './synthesis-service.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createSynthesisService Cache-Control metadata', () => {
  it('sets immutable Cache-Control for speech/<uuid>.mp3 and omits it for smoke/check.mp3', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { storage, objects } = memoryObjectStorage();
    const service = createSynthesisService({
      loadEngine: async () => toneEngine(),
      encoder: mp3Encoder(speechConfig.encoding.comment),
      storage,
      config: speechConfig,
    });

    const speechKey = `speech/${randomUUID()}.mp3`;
    const speechResponse = await service.synthesize({
      body: {
        key: speechKey,
        text: 'resilient',
        voice: speechConfig.voice,
        modelRevision: speechConfig.modelRevision,
        encodingVersion: speechConfig.encoding.version,
      },
    });
    const smokeResponse = await service.synthesize({
      body: {
        key: SMOKE_OBJECT_KEY,
        text: 'check',
        voice: speechConfig.voice,
        modelRevision: speechConfig.modelRevision,
        encodingVersion: speechConfig.encoding.version,
      },
    });

    expect(speechResponse.status).toBe(200);
    expect(smokeResponse.status).toBe(200);
    expect(objects.get(speechKey)?.cacheControl).toBe(IMMUTABLE_AUDIO_CACHE_CONTROL);
    expect(objects.get(SMOKE_OBJECT_KEY)?.cacheControl).toBeUndefined();
  });
});

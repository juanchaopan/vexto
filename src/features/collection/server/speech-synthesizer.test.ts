import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { speechConfig } from '../../../lib/config/speech-config.ts';
import { IMMUTABLE_AUDIO_CACHE_CONTROL } from '../../../lib/storage/object-storage.ts';
import { memoryObjectStorage } from '../../../lib/storage/testing.ts';
import { mp3Encoder, toneEngine } from '../../speech/testing.ts';
import { createSpeechSynthesizer } from './speech-synthesizer.ts';

describe('createSpeechSynthesizer Cache-Control metadata', () => {
  it('uploads article audio with immutable Cache-Control metadata', async () => {
    const { storage, objects } = memoryObjectStorage();
    const synthesizer = createSpeechSynthesizer({
      engine: toneEngine(),
      encoder: mp3Encoder(speechConfig.encoding.comment),
      storage,
      config: speechConfig,
    });
    const objectKey = `articles/${randomUUID()}.mp3`;

    await synthesizer.synthesize({
      articleId: randomUUID(),
      objectKey,
      sentences: ['A quiet wing flew.'],
    });

    expect(objects.get(objectKey)).toMatchObject({
      contentType: 'audio/mpeg',
      cacheControl: IMMUTABLE_AUDIO_CACHE_CONTROL,
    });
  });
});

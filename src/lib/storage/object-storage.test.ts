import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createObjectStorage,
  IMMUTABLE_AUDIO_CACHE_CONTROL,
  objectStorageFromEnv,
  storageOriginFromEnv,
  type StorageSettings,
} from './object-storage.ts';
import { memoryObjectStorage } from './testing.ts';

const settings: StorageSettings = {
  endpoint: 'https://storage.example.test',
  region: 'us-east-2',
  bucket: 'audio',
  accessKeyId: 'test-access-key',
  secretAccessKey: 'test-secret-key',
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('storageOriginFromEnv', () => {
  it('returns the origin of an https or http S3_ENDPOINT and strips credentials, path, query and fragment', () => {
    expect(storageOriginFromEnv({ S3_ENDPOINT: 'https://storage.example.test' })).toBe(
      'https://storage.example.test',
    );
    expect(storageOriginFromEnv({ S3_ENDPOINT: 'http://127.0.0.1:9090' })).toBe(
      'http://127.0.0.1:9090',
    );
    expect(
      storageOriginFromEnv({
        S3_ENDPOINT: '  https://user:secret@storage.example.test:8443/vexto-bucket/sub?foo=1#top  ',
      }),
    ).toBe('https://storage.example.test:8443');
  });

  it('returns null without throwing when S3_ENDPOINT is unset, malformed or uses another protocol', () => {
    for (const value of [
      undefined,
      '',
      '   ',
      'not a url',
      'storage.example.test',
      'ftp://storage.example.test',
      'file:///tmp/bucket',
      'javascript:alert(1)',
      'data:text/plain,hello',
    ]) {
      expect(storageOriginFromEnv({ S3_ENDPOINT: value })).toBeNull();
    }
  });
});

describe('createObjectStorage and objectStorageFromEnv', () => {
  it('passes CacheControl on PutObjectCommand only when cacheControl is provided', async () => {
    const sent: PutObjectCommand[] = [];
    vi.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown) => {
      sent.push(command as PutObjectCommand);
      return {};
    }) as never);

    const storage = createObjectStorage(settings);
    const bytes = new Uint8Array([1, 2, 3]);

    await storage.putObject('speech/a.mp3', bytes, 'audio/mpeg', {
      cacheControl: IMMUTABLE_AUDIO_CACHE_CONTROL,
    });
    await storage.putObject('smoke/check.mp3', bytes, 'audio/mpeg');

    expect(sent).toHaveLength(2);
    expect(sent[0].input).toMatchObject({
      Bucket: 'audio',
      Key: 'speech/a.mp3',
      ContentType: 'audio/mpeg',
      ContentLength: 3,
      CacheControl: 'public, max-age=31536000, immutable',
    });
    expect(sent[1].input).toMatchObject({
      Bucket: 'audio',
      Key: 'smoke/check.mp3',
      ContentType: 'audio/mpeg',
      ContentLength: 3,
    });
    expect(sent[1].input).not.toHaveProperty('CacheControl');
  });

  it('forwards putObject options through objectStorageFromEnv', async () => {
    const sent: PutObjectCommand[] = [];
    vi.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown) => {
      sent.push(command as PutObjectCommand);
      return {};
    }) as never);

    const storage = objectStorageFromEnv({
      S3_ENDPOINT: settings.endpoint,
      S3_REGION: settings.region,
      S3_BUCKET: settings.bucket,
      S3_ACCESS_KEY_ID: settings.accessKeyId,
      S3_SECRET_ACCESS_KEY: settings.secretAccessKey,
    });
    await storage.putObject('articles/a.mp3', new Uint8Array([9]), 'audio/mpeg', {
      cacheControl: IMMUTABLE_AUDIO_CACHE_CONTROL,
    });

    expect(sent).toHaveLength(1);
    expect(sent[0].input.CacheControl).toBe(IMMUTABLE_AUDIO_CACHE_CONTROL);
  });
});

describe('memoryObjectStorage', () => {
  it('records cacheControl when supplied and leaves it undefined when omitted', async () => {
    const { storage, objects } = memoryObjectStorage();

    await storage.putObject('speech/1.mp3', new Uint8Array([1, 2]), 'audio/mpeg', {
      cacheControl: IMMUTABLE_AUDIO_CACHE_CONTROL,
    });
    await storage.putObject('smoke/check.mp3', new Uint8Array([3]), 'audio/mpeg');

    expect(objects.get('speech/1.mp3')).toEqual({
      body: new Uint8Array([1, 2]),
      contentType: 'audio/mpeg',
      cacheControl: IMMUTABLE_AUDIO_CACHE_CONTROL,
    });
    expect(objects.get('smoke/check.mp3')).toEqual({
      body: new Uint8Array([3]),
      contentType: 'audio/mpeg',
    });
    expect(objects.get('smoke/check.mp3')?.cacheControl).toBeUndefined();
  });
});

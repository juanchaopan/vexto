// The private audio bucket (.docs/architecture.md, 对象存储): Neon Object Storage over the S3
// protocol with path-style addresses, or S3Mock on a development machine and in tests. The
// bucket's location and credentials are the runtime values S3_ENDPOINT, S3_REGION, S3_BUCKET,
// S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY. Nothing connects when this module is imported, and
// the values are read on first use, so a process that never touches the bucket does not need
// them.
import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

/** Long-lived HTTP caching metadata for UUID-keyed immutable audio objects. */
export const IMMUTABLE_AUDIO_CACHE_CONTROL = 'public, max-age=31536000, immutable';

export type StorageSettings = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
};

export type PutObjectOptions = {
  cacheControl?: string;
};

export type ObjectStorage = {
  /** Writes the object, replacing one already at that key. */
  putObject(
    key: string,
    body: Uint8Array,
    contentType: string,
    options?: PutObjectOptions,
  ): Promise<void>;
  /** Deletes the object; deleting one that does not exist succeeds as well. */
  deleteObject(key: string): Promise<void>;
};

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The HTTP(S) origin of `S3_ENDPOINT` (scheme, host and optional port), or null when unset or
 * invalid. Strips credentials, bucket names, paths, queries and fragments so it is safe to emit
 * as a browser `<link rel="preconnect">` hint.
 */
export function storageOriginFromEnv(env: Env = process.env): string | null {
  const raw = env.S3_ENDPOINT?.trim();
  if (!raw) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin === 'null' ? null : parsed.origin;
  } catch {
    return null;
  }
}

function required(env: Env, name: string) {
  const value = env[name];
  if (!value) {
    throw new Error(`${name} is not set; it must name the audio bucket.`);
  }
  return value;
}

export function storageSettingsFromEnv(env: Env = process.env): StorageSettings {
  return {
    endpoint: required(env, 'S3_ENDPOINT'),
    region: required(env, 'S3_REGION'),
    bucket: required(env, 'S3_BUCKET'),
    accessKeyId: required(env, 'S3_ACCESS_KEY_ID'),
    secretAccessKey: required(env, 'S3_SECRET_ACCESS_KEY'),
  };
}

/** An S3 client for the bucket's endpoint, with path-style addresses. */
export function s3ClientFor(settings: StorageSettings): S3Client {
  return new S3Client({
    endpoint: settings.endpoint,
    region: settings.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: settings.accessKeyId,
      secretAccessKey: settings.secretAccessKey,
    },
  });
}

export function createObjectStorage(settings: StorageSettings): ObjectStorage {
  const client = s3ClientFor(settings);
  return {
    async putObject(key, body, contentType, options) {
      await client.send(
        new PutObjectCommand({
          Bucket: settings.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ContentLength: body.byteLength,
          ...(options?.cacheControl ? { CacheControl: options.cacheControl } : {}),
        }),
      );
    },
    async deleteObject(key) {
      await client.send(new DeleteObjectCommand({ Bucket: settings.bucket, Key: key }));
    },
  };
}

/** The bucket of the runtime values; its client is made on the first call. */
export function objectStorageFromEnv(env: Env = process.env): ObjectStorage {
  let storage: ObjectStorage | undefined;
  const current = () => (storage ??= createObjectStorage(storageSettingsFromEnv(env)));
  return {
    putObject: (key, body, contentType, options) =>
      current().putObject(key, body, contentType, options),
    deleteObject: (key) => current().deleteObject(key),
  };
}

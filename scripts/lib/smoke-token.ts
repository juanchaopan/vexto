// Seals and unseals the vexto-tts identity token passed from the deploy job to the isolated smoke
// job via job outputs. Uses HKDF-SHA256 with a fresh salt to derive a one-time AES-256-GCM key
// from S3_SECRET_ACCESS_KEY and binds the ciphertext to the repository, workflow run ID and target
// via AAD. Run attempt is omitted from AAD so re-running a failed smoke job within the token's
// 1-hour lifetime still decrypts.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

const VERSION = 1;
const HKDF_INFO = Buffer.from('vexto/deploy-smoke/tts-id-token/v1', 'utf8');
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + SALT_BYTES + IV_BYTES + TAG_BYTES;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface SmokeTokenContext {
  repository: string;
  runId: string;
  target: string;
}

function assertKeyMaterial(keyMaterial: string) {
  if (keyMaterial.trim().length === 0) {
    throw new Error('Smoke token key material must not be empty.');
  }
}

function buildAad(context: SmokeTokenContext) {
  if (
    context.repository.trim().length === 0 ||
    context.runId.trim().length === 0 ||
    context.target.trim().length === 0
  ) {
    throw new Error('Smoke token context requires non-empty repository, runId, and target.');
  }
  return Buffer.from(JSON.stringify([context.repository, context.runId, context.target]), 'utf8');
}

function deriveKey(keyMaterial: string, salt: Uint8Array) {
  return Buffer.from(
    hkdfSync('sha256', Buffer.from(keyMaterial, 'utf8'), salt, HKDF_INFO, KEY_BYTES),
  );
}

/** Encrypts a smoke identity token into a single-line base64url envelope. */
export function sealSmokeToken(token: string, keyMaterial: string, context: SmokeTokenContext) {
  if (token.trim().length === 0) {
    throw new Error('Smoke token must not be empty.');
  }
  assertKeyMaterial(keyMaterial);
  const aad = buildAad(context);

  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = deriveKey(keyMaterial, salt);

  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return Buffer.concat([Buffer.from([VERSION]), salt, iv, tag, ciphertext]).toString('base64url');
}

/** Authenticates and decrypts a single-line base64url smoke token envelope. */
export function unsealSmokeToken(sealed: string, keyMaterial: string, context: SmokeTokenContext) {
  assertKeyMaterial(keyMaterial);
  const aad = buildAad(context);

  if (!BASE64URL_PATTERN.test(sealed)) {
    throw new Error('Sealed smoke token is malformed.');
  }
  const payload = Buffer.from(sealed, 'base64url');
  if (payload.toString('base64url') !== sealed || payload.length <= HEADER_BYTES) {
    throw new Error('Sealed smoke token is malformed.');
  }
  if (payload[0] !== VERSION) {
    throw new Error('Unsupported sealed smoke token version.');
  }

  const salt = payload.subarray(1, 1 + SALT_BYTES);
  const iv = payload.subarray(1 + SALT_BYTES, 1 + SALT_BYTES + IV_BYTES);
  const tag = payload.subarray(1 + SALT_BYTES + IV_BYTES, HEADER_BYTES);
  const ciphertext = payload.subarray(HEADER_BYTES);
  const key = deriveKey(keyMaterial, salt);

  let plaintext: string;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('Could not unseal smoke token.');
  }

  if (plaintext.trim().length === 0) {
    throw new Error('Unsealed smoke token is empty.');
  }
  return plaintext;
}

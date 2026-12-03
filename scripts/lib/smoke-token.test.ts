import { describe, expect, it } from 'vitest';
import { sealSmokeToken, unsealSmokeToken, type SmokeTokenContext } from './smoke-token.ts';

const context: SmokeTokenContext = {
  repository: 'juanchaopan/vexto',
  runId: '1234567890',
  target: 'staging',
};

const keyMaterial = 'test-key-material';
const sampleToken = 'test-identity-token-for-vexto-deploy-smoke';

function flipByte(sealed: string, byteIndex: number) {
  const payload = Buffer.from(sealed, 'base64url');
  payload[byteIndex] ^= 0xff;
  return payload.toString('base64url');
}

describe('smoke-token', () => {
  it('round-trips a token and produces single-line base64url without leaking plaintext', () => {
    const sealed = sealSmokeToken(sampleToken, keyMaterial, context);

    expect(sealed).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(sealed).not.toContain(sampleToken);
    expect(sealed).not.toContain('vexto-deploy');
    expect(unsealSmokeToken(sealed, keyMaterial, context)).toBe(sampleToken);
  });

  it('uses fresh random salt and IV on every seal call', () => {
    const first = sealSmokeToken(sampleToken, keyMaterial, context);
    const second = sealSmokeToken(sampleToken, keyMaterial, context);

    expect(first).not.toBe(second);
    expect(unsealSmokeToken(first, keyMaterial, context)).toBe(sampleToken);
    expect(unsealSmokeToken(second, keyMaterial, context)).toBe(sampleToken);
  });

  it('rejects tampering in version, salt, IV, auth tag, or ciphertext', () => {
    const sealed = sealSmokeToken(sampleToken, keyMaterial, context);
    const rawLength = Buffer.from(sealed, 'base64url').length;

    // Layout: 1-byte version | 16-byte salt | 12-byte IV | 16-byte tag | ciphertext
    expect(() => unsealSmokeToken(flipByte(sealed, 0), keyMaterial, context)).toThrow(
      'Unsupported sealed smoke token version.',
    );
    expect(() => unsealSmokeToken(flipByte(sealed, 1), keyMaterial, context)).toThrow(
      'Could not unseal smoke token.',
    );
    expect(() => unsealSmokeToken(flipByte(sealed, 17), keyMaterial, context)).toThrow(
      'Could not unseal smoke token.',
    );
    expect(() => unsealSmokeToken(flipByte(sealed, 29), keyMaterial, context)).toThrow(
      'Could not unseal smoke token.',
    );
    expect(() => unsealSmokeToken(flipByte(sealed, rawLength - 1), keyMaterial, context)).toThrow(
      'Could not unseal smoke token.',
    );
  });

  it('rejects wrong key material or mismatched repository, runId, or target', () => {
    const sealed = sealSmokeToken(sampleToken, keyMaterial, context);

    expect(() => unsealSmokeToken(sealed, 'different-secret-key', context)).toThrow(
      'Could not unseal smoke token.',
    );
    expect(() =>
      unsealSmokeToken(sealed, keyMaterial, { ...context, repository: 'other/vexto' }),
    ).toThrow('Could not unseal smoke token.');
    expect(() => unsealSmokeToken(sealed, keyMaterial, { ...context, runId: '999999' })).toThrow(
      'Could not unseal smoke token.',
    );
    expect(() =>
      unsealSmokeToken(sealed, keyMaterial, { ...context, target: 'production' }),
    ).toThrow('Could not unseal smoke token.');
  });

  it('rejects empty or malformed inputs without leaking secrets in error messages', () => {
    expect(() => sealSmokeToken('', keyMaterial, context)).toThrow('must not be empty');
    expect(() => sealSmokeToken('   ', keyMaterial, context)).toThrow('must not be empty');
    expect(() => sealSmokeToken(sampleToken, '', context)).toThrow('key material');
    expect(() => sealSmokeToken(sampleToken, keyMaterial, { ...context, repository: '' })).toThrow(
      'context',
    );
    expect(() => sealSmokeToken(sampleToken, keyMaterial, { ...context, runId: ' ' })).toThrow(
      'context',
    );
    expect(() => sealSmokeToken(sampleToken, keyMaterial, { ...context, target: '' })).toThrow(
      'context',
    );

    expect(() => unsealSmokeToken('', keyMaterial, context)).toThrow('malformed');
    expect(() => unsealSmokeToken('not valid!@#', keyMaterial, context)).toThrow('malformed');
    expect(() => unsealSmokeToken('ab==', keyMaterial, context)).toThrow('malformed');
    expect(() => unsealSmokeToken('a\nb', keyMaterial, context)).toThrow('malformed');
    // Truncated envelope (45 bytes = header only, 0 bytes ciphertext)
    const headerOnly = Buffer.alloc(45, 1).toString('base64url');
    expect(() => unsealSmokeToken(headerOnly, keyMaterial, context)).toThrow('malformed');

    // Verify no secret leaks in error message
    const sealed = sealSmokeToken(sampleToken, keyMaterial, context);
    try {
      unsealSmokeToken(sealed, 'wrong-key-value-xyz', context);
      expect.unreachable('Expected unsealSmokeToken to throw');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).not.toContain(sampleToken);
      expect(message).not.toContain('wrong-key-value-xyz');
      expect(message).not.toContain(sealed);
    }
  });
});

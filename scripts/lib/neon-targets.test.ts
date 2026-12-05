import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  connectionStringArgs,
  neonTarget,
  parseNeonTargets,
  parseStorageCredentials,
  parseStorageTokenId,
  readConnectionString,
  requireTargetStorage,
  storageCredentialRevealArgs,
  storageCredentialsListArgs,
  type NeonStorageTarget,
} from './neon-targets.ts';
import { repoRoot } from './node-tools.ts';

const storage: NeonStorageTarget = {
  bucket: 'vexto-staging-audio',
  endpoint: 'https://br-quiet-sun-a1b2c3d4.storage.c-8.us-east-2.aws.neon.tech',
  region: 'us-east-2',
  credentialName: 'vexto-staging',
};

const staging = { projectId: 'calm-river-12345678', branchId: 'br-quiet-sun-a1b2c3d4' };

function configWith(target: Record<string, unknown>) {
  return JSON.stringify({ staging: target });
}

describe('parseNeonTargets', () => {
  it('reads each target with optional database and storage blocks', () => {
    const json = JSON.stringify({
      staging: { ...staging, database: 'neondb', storage },
      production: { projectId: 'misty-lake-87654321', branchId: 'br-dark-moon-z9y8x7w6' },
    });
    expect(parseNeonTargets(json)).toEqual({
      staging: { ...staging, database: 'neondb', storage },
      production: { projectId: 'misty-lake-87654321', branchId: 'br-dark-moon-z9y8x7w6' },
    });
  });

  it('accepts the repository configuration with staging storage and optional production storage', () => {
    const text = readFileSync(path.join(repoRoot, 'scripts', 'neon-targets.json'), 'utf8');
    const targets = parseNeonTargets(text);
    expect(Object.keys(targets)).toEqual(['staging', 'production']);
    expect(targets.staging.storage).toEqual({
      bucket: 'vexto-staging-audio',
      endpoint: 'https://br-cool-king-bdzirfp0.storage.c-8.us-east-2.aws.neon.tech',
      region: 'us-east-2',
      credentialName: 'vexto-staging',
    });
    expect(targets.production.storage).toBeUndefined();
  });

  it('rejects a configuration without targets or with unknown fields', () => {
    expect(() => parseNeonTargets('{}')).toThrow(/at least one target/);
    expect(() => parseNeonTargets('[]')).toThrow(/invalid/);
    expect(() => parseNeonTargets(configWith({ projectId: staging.projectId }))).toThrow(
      /staging\.branchId/,
    );
    expect(() => parseNeonTargets(configWith({ ...staging, role: 'owner' }))).toThrow(/invalid/);
    expect(() =>
      parseNeonTargets(configWith({ ...staging, storage: { ...storage, secret: 'nope' } })),
    ).toThrow(/invalid/);
  });

  it('rejects values a shell or the CLI would read as more than a name', () => {
    expect(() => parseNeonTargets(configWith({ ...staging, branchId: 'br-a & calc' }))).toThrow(
      /staging\.branchId must be a Neon ID/,
    );
    expect(() => parseNeonTargets(configWith({ ...staging, projectId: '-p' }))).toThrow(
      /projectId must be a Neon ID/,
    );
    expect(() => parseNeonTargets(configWith({ ...staging, database: '--psql' }))).toThrow(
      /database must be a database name/,
    );
    expect(() => parseNeonTargets(JSON.stringify({ 'Staging!': staging }))).toThrow(
      /Staging! Invalid key/,
    );
  });

  it('rejects invalid storage fields', () => {
    expect(() =>
      parseNeonTargets(
        configWith({
          ...staging,
          storage: { ...storage, endpoint: 'http://insecure.example.test' },
        }),
      ),
    ).toThrow(/staging\.storage\.endpoint/);
    expect(() =>
      parseNeonTargets(
        configWith({
          ...staging,
          storage: { ...storage, endpoint: 'https://user:pass@storage.example.test' },
        }),
      ),
    ).toThrow(/staging\.storage\.endpoint/);
    expect(() =>
      parseNeonTargets(
        configWith({ ...staging, storage: { ...storage, credentialName: '--bad-name' } }),
      ),
    ).toThrow(/staging\.storage\.credentialName/);
    expect(() =>
      parseNeonTargets(configWith({ ...staging, storage: { ...storage, bucket: 'Bad_Bucket' } })),
    ).toThrow(/staging\.storage\.bucket/);
    expect(() =>
      parseNeonTargets(configWith({ ...staging, storage: { ...storage, region: 'US_EAST' } })),
    ).toThrow(/staging\.storage\.region/);
  });
});

describe('neonTarget and requireTargetStorage', () => {
  const targets = { staging: { ...staging, storage }, production: staging };

  it('finds a configured target and its storage', () => {
    expect(neonTarget(targets, 'staging')).toBe(targets.staging);
    expect(requireTargetStorage(targets.staging, 'staging')).toEqual(storage);
  });

  it('lists the configured targets for an unknown name', () => {
    expect(() => neonTarget(targets, 'prod')).toThrow(
      'Unknown target "prod"; the configured targets are staging, production.',
    );
    expect(() => neonTarget(targets, 'constructor')).toThrow(/Unknown target/);
  });

  it('throws a clear error when a target has no storage configuration', () => {
    expect(() => requireTargetStorage(targets.production, 'production')).toThrow(
      'Target "production" has no storage configuration in scripts/neon-targets.json.',
    );
  });
});

describe('connectionStringArgs', () => {
  it('asks the pinned CLI for the branch’s direct connection string, without analytics', () => {
    expect(connectionStringArgs('9.9.3', { ...staging, database: 'neondb' })).toEqual([
      '--silent',
      'dlx',
      'neonctl@9.9.3',
      'connection-string',
      staging.branchId,
      '--project-id',
      staging.projectId,
      '--database-name',
      'neondb',
      '--no-analytics',
    ]);
  });

  it('leaves the database to the CLI when the target names none', () => {
    expect(connectionStringArgs('9.9.3', staging)).not.toContain('--database-name');
  });

  it('requires a plain version', () => {
    expect(() => connectionStringArgs(undefined, staging)).toThrow(/NEON_CLI_VERSION/);
    expect(() => connectionStringArgs('latest', staging)).toThrow(/NEON_CLI_VERSION/);
  });
});

describe('storageCredentialsListArgs and storageCredentialRevealArgs', () => {
  it('builds the pinned neonctl arguments for listing and revealing branch credentials', () => {
    expect(storageCredentialsListArgs('9.9.3', staging)).toEqual([
      '--silent',
      'dlx',
      'neonctl@9.9.3',
      'credentials',
      'list',
      '--project-id',
      staging.projectId,
      '--branch',
      staging.branchId,
      '-o',
      'json',
      '--no-analytics',
    ]);
    expect(storageCredentialRevealArgs('9.9.3', staging, 'tok_abc123-XYZ')).toEqual([
      '--silent',
      'dlx',
      'neonctl@9.9.3',
      'credentials',
      'reveal',
      'tok_abc123-XYZ',
      '--project-id',
      staging.projectId,
      '--branch',
      staging.branchId,
      '-o',
      'json',
      '--no-analytics',
    ]);
  });

  it('requires a valid CLI version and a safe shell-word token ID without leaking rejected values', () => {
    expect(() => storageCredentialsListArgs('invalid', staging)).toThrow(/NEON_CLI_VERSION/);
    expect(() => storageCredentialRevealArgs(undefined, staging, 'tok_1')).toThrow(
      /NEON_CLI_VERSION/,
    );
    for (const badToken of ['', '-flag', '--reveal', 'tok & whoami', 'tok\nline', 'tok;id']) {
      let message = '';
      try {
        storageCredentialRevealArgs('9.9.3', staging, badToken);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toBe('The Neon storage token ID is invalid.');
      if (badToken) {
        expect(message).not.toContain(badToken);
      }
    }
  });
});

describe('readConnectionString', () => {
  const url =
    'postgresql://neondb_owner:not-a-real-password@db.example.test/neondb?sslmode=require';

  it('returns the URL the CLI printed', () => {
    expect(readConnectionString(`${url}\n`)).toBe(url);
    expect(readConnectionString('postgres://u:p@localhost/db')).toBe('postgres://u:p@localhost/db');
  });

  it('rejects other output without repeating it', () => {
    for (const output of [
      '',
      `Logged in\n${url}\n`,
      'https://db.example.test/?not-a-real-password',
      'not-a-real-password',
    ]) {
      expect(() => readConnectionString(output)).toThrow(
        'The Neon CLI did not print a PostgreSQL connection string.',
      );
    }
  });
});

describe('parseStorageTokenId', () => {
  it('selects the matching credential with storage:write scope', () => {
    const stdout = JSON.stringify([
      {
        token_id: 'tok_readonly',
        name: 'vexto-staging',
        principal_type: 's3',
        scopes: ['storage:read'],
        created_at: '2026-12-01T00:00:00Z',
      },
      {
        token_id: 'tok_write_42',
        name: 'vexto-staging',
        principal_type: 's3',
        scopes: ['storage:read', 'storage:write'],
        created_at: '2026-12-02T00:00:00Z',
      },
      {
        token_id: 'tok_other',
        name: 'other-cred',
        principal_type: 's3',
        scopes: ['storage:write'],
        created_at: '2026-12-02T00:00:00Z',
      },
    ]);
    expect(parseStorageTokenId(stdout, 'vexto-staging')).toBe('tok_write_42');
  });

  it('tolerates unnamed credentials with missing or null name alongside the target credential', () => {
    const stdout = JSON.stringify([
      {
        token_id: 'tok_unnamed_missing',
        scopes: ['storage:read', 'storage:write'],
      },
      {
        token_id: 'tok_unnamed_null',
        name: null,
        scopes: ['storage:write'],
      },
      {
        token_id: 'tok_staging_99',
        name: 'vexto-staging',
        scopes: ['storage:read', 'storage:write'],
      },
    ]);
    expect(parseStorageTokenId(stdout, 'vexto-staging')).toBe('tok_staging_99');
  });

  it('fails without leaking stdout or token values on missing, ambiguous, or malformed output', () => {
    const secretMarker = 'tok_secret_value_do_not_leak';
    const cases: Array<[string, RegExp]> = [
      [`not json ${secretMarker}`, /valid storage credentials list/],
      [JSON.stringify({ token_id: secretMarker }), /valid storage credentials list/],
      [
        JSON.stringify([
          { token_id: secretMarker, name: 'vexto-staging', scopes: ['storage:read'] },
        ]),
        /No Neon storage credential named "vexto-staging"/,
      ],
      [
        JSON.stringify([
          { token_id: `${secretMarker}_1`, name: 'vexto-staging', scopes: ['storage:write'] },
          { token_id: `${secretMarker}_2`, name: 'vexto-staging', scopes: ['storage:write'] },
        ]),
        /More than one Neon storage credential named "vexto-staging"/,
      ],
      [
        JSON.stringify([
          { token_id: `--${secretMarker}`, name: 'vexto-staging', scopes: ['storage:write'] },
        ]),
        /invalid storage token ID/,
      ],
    ];

    for (const [stdout, pattern] of cases) {
      let message = '';
      try {
        parseStorageTokenId(stdout, 'vexto-staging');
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(pattern);
      expect(message).not.toContain(secretMarker);
    }
  });
});

describe('parseStorageCredentials', () => {
  it('maps token_id and s3_secret_access_key into StorageSettings', () => {
    const stdout = JSON.stringify({
      token_id: 'tok_access_key_123',
      name: 'vexto-staging',
      scopes: ['storage:read', 'storage:write'],
      api_token: 'unused_api_token',
      s3_secret_access_key: 'fake_s3_secret_key_456',
    });
    expect(parseStorageCredentials(stdout, storage)).toEqual({
      endpoint: storage.endpoint,
      region: storage.region,
      bucket: storage.bucket,
      accessKeyId: 'tok_access_key_123',
      secretAccessKey: 'fake_s3_secret_key_456',
    });
  });

  it('rejects malformed or incomplete credentials without repeating stdout or secrets', () => {
    const leakedSecret = 's3_super_secret_should_never_appear';
    const cases = [
      `plain text ${leakedSecret}`,
      JSON.stringify({ token_id: 'tok_1' }),
      JSON.stringify({ token_id: '', s3_secret_access_key: leakedSecret }),
      JSON.stringify({ token_id: 'tok_1', s3_secret_access_key: '' }),
      JSON.stringify({ token_id: 'tok 1', s3_secret_access_key: leakedSecret }),
      JSON.stringify({ token_id: 'tok_1', s3_secret_access_key: `${leakedSecret}\n` }),
    ];

    for (const stdout of cases) {
      let message = '';
      try {
        parseStorageCredentials(stdout, storage);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toBe('The Neon CLI did not print valid storage credentials.');
      expect(message).not.toContain(leakedSecret);
    }
  });
});

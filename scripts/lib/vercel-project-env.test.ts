import { describe, expect, it } from 'vitest';
import type { SyncPlan } from './runtime-env.ts';
import {
  envAddArgs,
  parseProjectEnv,
  readProjectEnv,
  syncVercelEnv,
  unwritableNames,
  type ProjectEnvEntry,
} from './vercel-project-env.ts';

const plan: SyncPlan = {
  upload: [
    { name: 'DATABASE_URL', kind: 'secret', readers: ['web', 'collect'], value: 'postgres://x' },
    { name: 'S3_BUCKET', kind: 'variable', readers: ['web'], value: 'bucket' },
  ],
  skipped: [],
  errors: [],
};

/** A plain Production entry, the shape the sync itself writes, with the given changes. */
function entry(key: string, changes: Partial<ProjectEnvEntry> = {}): ProjectEnvEntry {
  return {
    key,
    targets: ['production'],
    branchScoped: false,
    inCustomEnvironment: false,
    managedByIntegration: false,
    systemOrShared: false,
    ...changes,
  };
}

/** A sync whose writes and printed lines are recorded instead of reaching Vercel and the log. */
function recordedSync(
  entries: readonly ProjectEnvEntry[] | Error,
  changes: Partial<SyncPlan> = {},
) {
  const writes: { args: string[]; input: string }[] = [];
  const log: string[] = [];
  const errors: string[] = [];
  let reads = 0;
  const sync = {
    plan: { ...plan, ...changes },
    dryRun: false,
    cliVersion: '1.2.3',
    readProjectEnv: () => {
      reads += 1;
      return entries instanceof Error ? Promise.reject(entries) : Promise.resolve(entries);
    },
    write: (args: readonly string[], input: string) => {
      writes.push({ args: [...args], input });
      return Promise.resolve(0);
    },
    output: { log: (line: string) => log.push(line), error: (line: string) => errors.push(line) },
  };
  return { sync, writes, log, errors, reads: () => reads };
}

const removeOrSplit =
  'Remove those entries on the Vercel project, or split them so each name has one entry for Production alone (see .docs/decisions/0022-integration-managed-variables.md); nothing was written.';

describe('envAddArgs', () => {
  it('overwrites the Production value, as Sensitive for a secret', () => {
    expect(envAddArgs('DB_URL', 'secret')).toEqual([
      'env',
      'add',
      'DB_URL',
      '--environment',
      'production',
      '--force',
      '--yes',
      '--sensitive',
    ]);
  });

  it('stores a variable as a plain value', () => {
    expect(envAddArgs('BUCKET', 'variable').at(-1)).toBe('--no-sensitive');
  });
});

describe('syncVercelEnv', () => {
  it('writes nothing when a name has a Production entry it may not overwrite', async () => {
    const { sync, writes, errors } = recordedSync([
      entry('DATABASE_URL', { managedByIntegration: true }),
      entry('S3_BUCKET', { targets: ['production', 'preview'] }),
    ]);
    expect(await syncVercelEnv(sync)).toBe(1);
    expect(writes).toEqual([]);
    expect(errors).toEqual([
      'These names have a Production entry on the Vercel project that `vercel env add --force` may not overwrite: DATABASE_URL (managed by an integration), S3_BUCKET (one entry for production and preview).',
      removeOrSplit,
    ]);
  });

  it('overwrites the plain Production entries an earlier deployment wrote', async () => {
    const { sync, writes, errors } = recordedSync([
      entry('DATABASE_URL'),
      entry('S3_BUCKET'),
      entry('OTHER', { managedByIntegration: true, targets: ['production', 'preview'] }),
    ]);
    expect(await syncVercelEnv(sync)).toBe(0);
    expect(errors).toEqual([]);
    expect(writes.map(({ args, input }) => [args[2], args.at(-1), input])).toEqual([
      ['DATABASE_URL', '--sensitive', 'postgres://x'],
      ['S3_BUCKET', '--no-sensitive', 'bucket'],
    ]);
  });

  it('writes a name whose other entries are outside Production', async () => {
    const { sync, writes } = recordedSync([
      entry('DATABASE_URL', { targets: ['development'], managedByIntegration: true }),
      entry('S3_BUCKET', { targets: ['preview'], branchScoped: true }),
      entry('S3_BUCKET', { targets: [], inCustomEnvironment: true }),
    ]);
    expect(await syncVercelEnv(sync)).toBe(0);
    expect(writes.map(({ args }) => args[2])).toEqual(['DATABASE_URL', 'S3_BUCKET']);
  });

  it('writes nothing when the project variables cannot be read', async () => {
    const { sync, writes, errors } = recordedSync(new Error('Reading failed: HTTP 403.'));
    expect(await syncVercelEnv(sync)).toBe(1);
    expect(writes).toEqual([]);
    expect(errors).toEqual(['Reading failed: HTTP 403.', 'Nothing was written.']);
  });

  it('stops on the plan errors before reading the project', async () => {
    const recorded = recordedSync([], { errors: ['DB is a secret.'] });
    expect(await syncVercelEnv(recorded.sync)).toBe(1);
    expect(recorded.reads()).toBe(0);
    expect(recorded.writes).toEqual([]);
    expect(recorded.errors).toEqual(['DB is a secret.']);
  });

  it('reports the plan errors before a missing CLI version, and reads nothing', async () => {
    const recorded = recordedSync([], { errors: ['DB is a secret.'] });
    expect(await syncVercelEnv({ ...recorded.sync, cliVersion: '' })).toBe(1);
    expect(recorded.reads()).toBe(0);
    expect(recorded.errors).toEqual([
      'DB is a secret.',
      'VERCEL_CLI_VERSION must be a version such as 1.2.3.',
    ]);

    const latest = recordedSync([]);
    expect(await syncVercelEnv({ ...latest.sync, cliVersion: 'latest' })).toBe(1);
    expect(latest.reads()).toBe(0);
    expect(latest.writes).toEqual([]);
    expect(latest.errors).toEqual(['VERCEL_CLI_VERSION must be a version such as 1.2.3.']);
  });

  it('makes the same checks in a dry run, without a CLI version, and writes nothing', async () => {
    const managed = recordedSync([entry('S3_BUCKET', { managedByIntegration: true })]);
    expect(await syncVercelEnv({ ...managed.sync, dryRun: true, cliVersion: '' })).toBe(1);
    expect(managed.errors[0]).toContain('S3_BUCKET (managed by an integration)');

    const clear = recordedSync([], { skipped: ['REGION'] });
    expect(await syncVercelEnv({ ...clear.sync, dryRun: true, cliVersion: '' })).toBe(0);
    expect(clear.reads()).toBe(1);
    expect(clear.writes).toEqual([]);
    expect(clear.log).toEqual([
      'Would write secret DATABASE_URL: vercel env add DATABASE_URL --environment production --force --yes --sensitive',
      'Would write variable S3_BUCKET: vercel env add S3_BUCKET --environment production --force --yes --no-sensitive',
      'No value in the GitHub environment, left as they are: REGION.',
    ]);
  });

  it('goes on after a failed write and reports the failure', async () => {
    const recorded = recordedSync([]);
    const sync = {
      ...recorded.sync,
      write: (args: readonly string[]) => Promise.resolve(args[2] === 'DATABASE_URL' ? 1 : 0),
    };
    expect(await syncVercelEnv(sync)).toBe(1);
    expect(recorded.errors).toEqual(['Writing DATABASE_URL to Vercel failed.']);
  });
});

describe('unwritableNames', () => {
  it('gives each reason a Production entry may not be overwritten', () => {
    const cases: [Partial<ProjectEnvEntry>, string][] = [
      [{ managedByIntegration: true }, 'managed by an integration'],
      [{ systemOrShared: true }, 'a system or shared variable'],
      [{ targets: ['production', 'preview'] }, 'one entry for production and preview'],
      [
        { targets: ['development', 'production', 'preview'] },
        'one entry for production, development and preview',
      ],
      [{ inCustomEnvironment: true }, 'one entry for production and a custom environment'],
      [{ branchScoped: true }, 'scoped to a Git branch'],
    ];
    for (const [changes, reason] of cases) {
      expect(unwritableNames(['A'], [entry('A', changes)])).toEqual([
        { name: 'A', reasons: [reason] },
      ]);
    }
  });

  it('names each name once with all its reasons, in the given order', () => {
    const entries: ProjectEnvEntry[] = [
      entry('B', { targets: ['preview', 'production'], managedByIntegration: true }),
      entry('A', { managedByIntegration: true }),
      entry('A', { branchScoped: true, managedByIntegration: true }),
      entry('C'),
      entry('D', { targets: ['development', 'preview'], managedByIntegration: true }),
    ];
    expect(unwritableNames(['A', 'B', 'C', 'D', 'E'], entries)).toEqual([
      { name: 'A', reasons: ['managed by an integration', 'scoped to a Git branch'] },
      { name: 'B', reasons: ['managed by an integration', 'one entry for production and preview'] },
    ]);
  });

  it('passes the plain entries the sync writes', () => {
    expect(unwritableNames(['A', 'B'], [entry('A'), entry('B')])).toEqual([]);
  });
});

describe('parseProjectEnv', () => {
  it('keeps the shape of each variable and drops its value', () => {
    const body = {
      envs: [
        {
          key: 'DATABASE_URL',
          value: 'encrypted',
          type: 'encrypted',
          target: ['production', 'preview'],
          configurationId: 'icfg_1',
        },
        {
          key: 'S3_BUCKET',
          value: 'b',
          type: 'plain',
          target: 'production',
          configurationId: null,
          gitBranch: null,
          customEnvironmentIds: [],
          contentHint: null,
        },
        { key: 'CUSTOM', value: 'c' },
      ],
      hiddenProductionEnvCount: 0,
      pagination: { count: 3, next: null, prev: null },
    };
    const parsed = parseProjectEnv(body);
    expect(parsed).toEqual([
      entry('DATABASE_URL', { targets: ['production', 'preview'], managedByIntegration: true }),
      entry('S3_BUCKET'),
      entry('CUSTOM', { targets: [] }),
    ]);
    expect(JSON.stringify(parsed)).not.toMatch(/encrypted|"b"|"c"/);
  });

  it('counts a Marketplace integration or a store by its content hint', () => {
    const body = {
      envs: [
        {
          key: 'STORE_SECRET',
          value: 'v',
          type: 'encrypted',
          target: ['production'],
          contentHint: {
            type: 'integration-store-secret',
            storeId: 'store_1',
            integrationId: 'oac_1',
            integrationProductId: 'iap_1',
            integrationConfigurationId: 'icfg_1',
          },
        },
        {
          key: 'BY_CONFIGURATION',
          target: ['production'],
          contentHint: { type: 'unknown', integrationConfigurationId: 'icfg_2' },
        },
        {
          key: 'BY_STORE',
          target: ['production'],
          contentHint: { type: 'redis-url', storeId: 's' },
        },
        { key: 'BY_TYPE', target: ['production'], contentHint: { type: 'integration-other' } },
        { key: 'FLAGS', target: ['production'], contentHint: { type: 'flags-connection-string' } },
      ],
    };
    expect(parseProjectEnv(body).map((e) => [e.key, e.managedByIntegration])).toEqual([
      ['STORE_SECRET', true],
      ['BY_CONFIGURATION', true],
      ['BY_STORE', true],
      ['BY_TYPE', true],
      ['FLAGS', false],
    ]);
  });

  it('reads a branch, custom environments and system or shared variables', () => {
    const body = {
      envs: [
        { key: 'BRANCH', target: ['preview'], gitBranch: 'feature/x' },
        { key: 'CUSTOM', target: [], customEnvironmentIds: ['env_1'] },
        { key: 'SYSTEM_TYPE', target: ['production'], type: 'system' },
        { key: 'SYSTEM_FLAG', target: ['production'], type: 'encrypted', system: true },
        { key: 'SHARED', target: ['production'], type: 'shared' },
      ],
    };
    expect(parseProjectEnv(body)).toEqual([
      entry('BRANCH', { targets: ['preview'], branchScoped: true }),
      entry('CUSTOM', { targets: [], inCustomEnvironment: true }),
      entry('SYSTEM_TYPE', { systemOrShared: true }),
      entry('SYSTEM_FLAG', { systemOrShared: true }),
      entry('SHARED', { systemOrShared: true }),
    ]);
  });

  it('fails on a response that is not a complete list, without repeating it', () => {
    expect(() => parseProjectEnv({ error: { message: 'secret-text' } })).toThrow(
      'Reading the environment variables of the Vercel project failed: the response is not a list of variables.',
    );
    expect(() => parseProjectEnv({ envs: [{ value: 'secret-text' }] })).toThrow(
      'not a list of variables',
    );
    expect(() => parseProjectEnv({ envs: [], pagination: { next: 1700000000000 } })).toThrow(
      'more than one page',
    );
  });

  it('fails on a list that hides Production variables', () => {
    expect(() =>
      parseProjectEnv({
        envs: [{ key: 'A', target: ['production'] }],
        hiddenProductionEnvCount: 2,
      }),
    ).toThrow(
      /^Reading the environment variables of the Vercel project failed: the list hides 2 Production variables\.$/,
    );
    expect(() => parseProjectEnv({ envs: [], hiddenProductionEnvCount: 'many' })).toThrow(
      'not a list of variables',
    );
  });
});

describe('readProjectEnv', () => {
  const env = { VERCEL_TOKEN: 'token-1', VERCEL_PROJECT_ID: 'prj_1', VERCEL_ORG_ID: 'team_1' };

  /** A fetch that records its requests and answers each with the given response or error. */
  function fakeFetch(answer: (signal: AbortSignal) => Response | Error | Promise<never>) {
    const requests: { url: string; headers: unknown; signal: unknown }[] = [];
    const impl: typeof fetch = (input, init) => {
      requests.push({ url: String(input), headers: init?.headers, signal: init?.signal });
      const result = answer(init?.signal as AbortSignal);
      if (result instanceof Promise) {
        return result;
      }
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    };
    return { impl, requests };
  }

  it("asks for the team's project with the token in the header and a time limit", async () => {
    const { impl, requests } = fakeFetch(() => Response.json({ envs: [] }));
    expect(await readProjectEnv(env, impl)).toEqual([]);
    expect(requests).toEqual([
      {
        url: 'https://api.vercel.com/v10/projects/prj_1/env?teamId=team_1',
        headers: { Authorization: 'Bearer token-1' },
        signal: expect.any(AbortSignal),
      },
    ]);
  });

  it('names no team for a personal account', async () => {
    const { impl, requests } = fakeFetch(() => Response.json({ envs: [] }));
    await readProjectEnv({ ...env, VERCEL_ORG_ID: 'user_1' }, impl);
    expect(requests[0].url).toBe('https://api.vercel.com/v10/projects/prj_1/env');
  });

  it('reports a failure by its kind only', async () => {
    const refused = fakeFetch(() => new Response('secret-text', { status: 403 }));
    await expect(readProjectEnv(env, refused.impl)).rejects.toThrow(
      /^Reading the environment variables of the Vercel project failed: Vercel answered with HTTP 403\.$/,
    );
    const broken = fakeFetch(() => new Response('secret-text <html>', { status: 200 }));
    await expect(readProjectEnv(env, broken.impl)).rejects.toThrow(/: the response is not JSON\.$/);
    const offline = fakeFetch(() => new TypeError('fetch failed token-1'));
    await expect(readProjectEnv(env, offline.impl)).rejects.toThrow(
      /: the request did not complete\.$/,
    );
  });

  it('stops a request that takes too long, as one that did not complete', async () => {
    const stalled = fakeFetch(
      (signal) =>
        new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason as Error));
        }),
    );
    await expect(readProjectEnv(env, stalled.impl, 10)).rejects.toThrow(
      /^Reading the environment variables of the Vercel project failed: the request did not complete\.$/,
    );
  });

  it('asks nothing when a setting is missing', async () => {
    const { impl, requests } = fakeFetch(() => Response.json({ envs: [] }));
    await expect(readProjectEnv({ ...env, VERCEL_TOKEN: '' }, impl)).rejects.toThrow(
      ': VERCEL_TOKEN is not set.',
    );
    expect(requests).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import type { SyncPlan } from './runtime-env.ts';
import {
  envAddArgs,
  integrationManagedNames,
  parseProjectEnv,
  readProjectEnv,
  syncVercelEnv,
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
  it('writes nothing when an integration manages a name it would write to Production', async () => {
    const { sync, writes, errors } = recordedSync([
      { key: 'DATABASE_URL', targets: ['production', 'preview'], managedByIntegration: true },
    ]);
    expect(await syncVercelEnv(sync)).toBe(1);
    expect(writes).toEqual([]);
    expect(errors).toEqual([
      'An integration manages these names on the Vercel project, so the sync cannot overwrite them: DATABASE_URL.',
      'Remove them from the Vercel project (see .docs/decisions/0022-integration-managed-variables.md); nothing was written.',
    ]);
  });

  it('writes every planned value in order when no integration manages a name', async () => {
    const { sync, writes, errors } = recordedSync([
      { key: 'DATABASE_URL', targets: ['production'], managedByIntegration: false },
      { key: 'OTHER', targets: ['production'], managedByIntegration: true },
    ]);
    expect(await syncVercelEnv(sync)).toBe(0);
    expect(errors).toEqual([]);
    expect(writes.map(({ args, input }) => [args[2], args.at(-1), input])).toEqual([
      ['DATABASE_URL', '--sensitive', 'postgres://x'],
      ['S3_BUCKET', '--no-sensitive', 'bucket'],
    ]);
  });

  it('writes a name an integration manages only in Development', async () => {
    const { sync, writes } = recordedSync([
      { key: 'DATABASE_URL', targets: ['development'], managedByIntegration: true },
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

  it('makes the same checks in a dry run and writes nothing', async () => {
    const managed = recordedSync([
      { key: 'S3_BUCKET', targets: ['production'], managedByIntegration: true },
    ]);
    expect(await syncVercelEnv({ ...managed.sync, dryRun: true })).toBe(1);
    expect(managed.errors[0]).toContain('S3_BUCKET');

    const clear = recordedSync([], { skipped: ['REGION'] });
    expect(await syncVercelEnv({ ...clear.sync, dryRun: true })).toBe(0);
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

describe('integrationManagedNames', () => {
  it('names only what an integration manages in Production, in the given order', () => {
    const entries: ProjectEnvEntry[] = [
      { key: 'B', targets: ['preview', 'production'], managedByIntegration: true },
      { key: 'A', targets: ['production'], managedByIntegration: true },
      { key: 'C', targets: ['production'], managedByIntegration: false },
      { key: 'D', targets: ['development', 'preview'], managedByIntegration: true },
    ];
    expect(integrationManagedNames(['A', 'B', 'C', 'D', 'E'], entries)).toEqual(['A', 'B']);
  });
});

describe('parseProjectEnv', () => {
  it('keeps the name, the environments and whether an integration manages each variable', () => {
    const body = {
      envs: [
        {
          key: 'DATABASE_URL',
          value: 'encrypted',
          type: 'encrypted',
          target: ['production', 'preview'],
          configurationId: 'icfg_1',
        },
        { key: 'S3_BUCKET', value: 'b', target: 'production', configurationId: null },
        { key: 'CUSTOM', value: 'c' },
      ],
      pagination: { count: 3, next: null, prev: null },
    };
    expect(parseProjectEnv(body)).toEqual([
      { key: 'DATABASE_URL', targets: ['production', 'preview'], managedByIntegration: true },
      { key: 'S3_BUCKET', targets: ['production'], managedByIntegration: false },
      { key: 'CUSTOM', targets: [], managedByIntegration: false },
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
});

describe('readProjectEnv', () => {
  const env = { VERCEL_TOKEN: 'token-1', VERCEL_PROJECT_ID: 'prj_1', VERCEL_ORG_ID: 'team_1' };

  /** A fetch that records its requests and answers each with the given response or error. */
  function fakeFetch(answer: () => Response | Error) {
    const requests: { url: string; headers: unknown }[] = [];
    const impl: typeof fetch = (input, init) => {
      requests.push({ url: String(input), headers: init?.headers });
      const result = answer();
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    };
    return { impl, requests };
  }

  it("asks for the team's project with the token in the header", async () => {
    const { impl, requests } = fakeFetch(() => Response.json({ envs: [] }));
    expect(await readProjectEnv(env, impl)).toEqual([]);
    expect(requests).toEqual([
      {
        url: 'https://api.vercel.com/v10/projects/prj_1/env?teamId=team_1',
        headers: { Authorization: 'Bearer token-1' },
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

  it('asks nothing when a setting is missing', async () => {
    const { impl, requests } = fakeFetch(() => Response.json({ envs: [] }));
    await expect(readProjectEnv({ ...env, VERCEL_TOKEN: '' }, impl)).rejects.toThrow(
      ': VERCEL_TOKEN is not set.',
    );
    expect(requests).toEqual([]);
  });
});

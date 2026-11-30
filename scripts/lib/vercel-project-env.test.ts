import { describe, expect, it } from 'vitest';
import type { SyncPlan } from './runtime-env.ts';
import { syncVercelEnv, type ProjectEnvEntry } from './vercel-project-env.ts';

const plan: SyncPlan = {
  upload: [
    { name: 'DATABASE_URL', kind: 'secret', readers: ['web', 'collect'], value: 'postgres://x' },
    { name: 'S3_BUCKET', kind: 'variable', readers: ['web'], value: 'bucket' },
  ],
  skipped: [],
  errors: [],
};

/** A sync whose writes and printed lines are recorded instead of reaching Vercel and the log. */
function recordedSync(entries: readonly ProjectEnvEntry[]) {
  const writes: string[][] = [];
  const log: string[] = [];
  const errors: string[] = [];
  const sync = {
    plan,
    dryRun: false,
    readProjectEnv: () => Promise.resolve(entries),
    write: (args: readonly string[]) => {
      writes.push([...args]);
      return Promise.resolve(0);
    },
    output: { log: (line: string) => log.push(line), error: (line: string) => errors.push(line) },
  };
  return { sync, writes, log, errors };
}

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
});

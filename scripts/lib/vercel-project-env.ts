// Copies the web application's runtime values into the Production environment of the target's
// Vercel project, after checking the project's own environment variables. Vercel refuses to
// overwrite a variable an integration manages, even with `vercel env add --force`, so a name the
// sync writes that an integration manages in Production would fail on its own while the other
// names were written. The sync reads the project's variables once before writing anything and
// stops with those names, so Vercel is never left half updated (see
// .docs/decisions/0022-integration-managed-variables.md).
//
// Only the name, the target environments and whether an integration manages each variable are
// kept from the project's list. The list can hold encrypted values, so neither the response nor
// any part of it is printed.
import { z } from 'zod';
import type { RuntimeValueKind, StepEnv, SyncPlan } from './runtime-env.ts';

/** The Vercel environment the sync writes to, and so the one its check looks at. */
const vercelEnvironment = 'production';

/**
 * Arguments of `vercel env add` for one value. The value itself is never an argument: the
 * command reads it from standard input.
 */
export function envAddArgs(name: string, kind: RuntimeValueKind) {
  return [
    'env',
    'add',
    name,
    '--environment',
    vercelEnvironment,
    '--force',
    '--yes',
    kind === 'secret' ? '--sensitive' : '--no-sensitive',
  ];
}

/** One environment variable of the Vercel project, without its value. */
export type ProjectEnvEntry = {
  key: string;
  /** The project's environments the variable applies to, such as production and preview. */
  targets: readonly string[];
  /** Whether an integration created the variable and manages it. */
  managedByIntegration: boolean;
};

// The response of GET /v10/projects/{project}/env. Each entry names its environments as one
// string or a list; an integration's entries carry the ID of its configuration. Every other
// field, the value among them, is dropped while parsing.
const projectEnvSchema = z.object({
  envs: z.array(
    z.object({
      key: z.string(),
      target: z.union([z.string(), z.array(z.string())]).nullish(),
      configurationId: z.string().nullish(),
    }),
  ),
  pagination: z.object({ next: z.number().nullish() }).nullish(),
});

const readFailure = 'Reading the environment variables of the Vercel project failed';

/**
 * The entries of the project's list, from the API's JSON response. A list that is not complete
 * in one response stops the sync, since a variable left unread could be one an integration
 * manages.
 */
export function parseProjectEnv(body: unknown): ProjectEnvEntry[] {
  const result = projectEnvSchema.safeParse(body);
  if (!result.success) {
    throw new Error(`${readFailure}: the response is not a list of variables.`);
  }
  if (result.data.pagination?.next != null) {
    throw new Error(`${readFailure}: the list spans more than one page.`);
  }
  return result.data.envs.map(({ key, target, configurationId }) => ({
    key,
    targets: typeof target === 'string' ? [target] : (target ?? []),
    managedByIntegration: Boolean(configurationId),
  }));
}

function required(env: StepEnv, name: string) {
  const value = env[name];
  if (!value) {
    throw new Error(`${readFailure}: ${name} is not set.`);
  }
  return value;
}

/**
 * Reads the environment variables of the project VERCEL_PROJECT_ID, with the token VERCEL_TOKEN.
 * The token goes in the request's header only. Like the Vercel CLI, the request names
 * VERCEL_ORG_ID as the team only when it is a team's ID, since a personal account is addressed
 * without one. Every failure is reported by its kind only.
 */
export async function readProjectEnv(env: StepEnv, fetchImpl: typeof fetch = fetch) {
  const token = required(env, 'VERCEL_TOKEN');
  const projectId = required(env, 'VERCEL_PROJECT_ID');
  const orgId = required(env, 'VERCEL_ORG_ID');
  const url = new URL(`https://api.vercel.com/v10/projects/${encodeURIComponent(projectId)}/env`);
  if (orgId.startsWith('team_')) {
    url.searchParams.set('teamId', orgId);
  }
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
  } catch {
    throw new Error(`${readFailure}: the request did not complete.`);
  }
  if (!response.ok) {
    throw new Error(`${readFailure}: Vercel answered with HTTP ${response.status}.`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`${readFailure}: the response is not JSON.`);
  }
  return parseProjectEnv(body);
}

/**
 * The names, among those about to be written, that an integration manages in the environment
 * the sync writes to, in the order given. A variable of the same name in other environments
 * only, such as Development or Preview, does not stop the write.
 */
export function integrationManagedNames(
  names: readonly string[],
  entries: readonly ProjectEnvEntry[],
) {
  return names.filter((name) =>
    entries.some(
      (entry) =>
        entry.key === name &&
        entry.managedByIntegration &&
        entry.targets.includes(vercelEnvironment),
    ),
  );
}

export type SyncOutput = {
  log: (line: string) => void;
  error: (line: string) => void;
};

export type VercelSync = {
  plan: SyncPlan;
  /** Prints what would be written, by name and kind only, and writes nothing. */
  dryRun: boolean;
  readProjectEnv: () => Promise<readonly ProjectEnvEntry[]>;
  /** Runs `vercel` with these arguments and the value on standard input; resolves to its exit code. */
  write: (args: readonly string[], input: string) => Promise<number>;
  output: SyncOutput;
};

/** The reasons the sync stops before its first write; empty when it may write. */
async function reasonsToStop(sync: VercelSync) {
  const { plan } = sync;
  if (plan.errors.length > 0) {
    return plan.errors;
  }
  let entries: readonly ProjectEnvEntry[];
  try {
    entries = await sync.readProjectEnv();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [reason, 'Nothing was written.'];
  }
  const managed = integrationManagedNames(
    plan.upload.map((value) => value.name),
    entries,
  );
  if (managed.length > 0) {
    return [
      `An integration manages these names on the Vercel project, so the sync cannot overwrite them: ${managed.join(', ')}.`,
      'Remove them from the Vercel project (see .docs/decisions/0022-integration-managed-variables.md); nothing was written.',
    ];
  }
  return [];
}

/**
 * Copies the planned values and resolves to the exit code. The plan's errors, a failed read of
 * the project's variables and a name an integration manages in Production each stop the sync
 * before the first write; the dry run makes the same checks.
 */
export async function syncVercelEnv(sync: VercelSync): Promise<number> {
  const { plan, dryRun, output } = sync;
  const reasons = await reasonsToStop(sync);
  if (reasons.length > 0) {
    reasons.forEach((reason) => output.error(reason));
    return 1;
  }
  let failed = 0;
  for (const { name, kind, value } of plan.upload) {
    const args = envAddArgs(name, kind);
    output.log(`${dryRun ? 'Would write' : 'Writing'} ${kind} ${name}: vercel ${args.join(' ')}`);
    if (!dryRun && (await sync.write(args, value)) !== 0) {
      output.error(`Writing ${name} to Vercel failed.`);
      failed += 1;
    }
  }
  if (plan.skipped.length > 0) {
    output.log(`No value in the GitHub environment, left as they are: ${plan.skipped.join(', ')}.`);
  }
  return failed > 0 ? 1 : 0;
}

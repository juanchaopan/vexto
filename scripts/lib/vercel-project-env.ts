// Copies the web application's runtime values into the Production environment of the target's
// Vercel project, after checking the project's own environment variables. The sync writes each
// name as one plain entry for Production alone, with `vercel env add --force`, which overwrites
// only a Production entry of that same shape. A Production entry of another shape (one an
// integration manages, a system or shared variable, one entry that also covers Preview,
// Development or a custom environment, or one scoped to a Git branch) can make Vercel refuse the
// write, so that name would fail on its own while the other names were written. The sync reads
// the project's variables once before writing anything and stops with those names and the reason
// for each, so Vercel is never left half updated (see
// .docs/decisions/0022-integration-managed-variables.md). The plain entries the sync wrote on an
// earlier deployment are overwritten as usual.
//
// Only the shape of each variable is kept from the project's list: its name, environments,
// branch, custom environments and whether an integration, the system or a share provides it. The
// list can hold encrypted values, so neither the response nor any part of it is printed.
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

/** One environment variable of the Vercel project, by its shape and without its value. */
export type ProjectEnvEntry = {
  key: string;
  /** The project's standard environments the entry applies to, such as production and preview. */
  targets: readonly string[];
  /** Whether the entry applies to one Git branch only. */
  branchScoped: boolean;
  /** Whether the entry also applies to one or more custom environments. */
  inCustomEnvironment: boolean;
  /** Whether an integration created the entry and manages it. */
  managedByIntegration: boolean;
  /** Whether the entry is a Vercel system variable or a shared variable linked to the project. */
  systemOrShared: boolean;
};

// The response of GET /v10/projects/{project}/env. Each entry names its environments as one
// string or a list. An integration's entry carries the ID of its configuration; a Marketplace
// integration's or a store's entry may instead carry them in its content hint, whose type then
// starts with "integration-" or which names the store. A system variable has the type "system"
// or the flag `system`. One form of the response leaves some Production variables out of `envs`
// and gives only their number, `hiddenProductionEnvCount`. Every other field, the value among
// them, is dropped while parsing.
const projectEnvSchema = z.object({
  envs: z.array(
    z.object({
      key: z.string(),
      target: z.union([z.string(), z.array(z.string())]).nullish(),
      type: z.string().nullish(),
      system: z.boolean().nullish(),
      gitBranch: z.string().nullish(),
      customEnvironmentIds: z.array(z.string()).nullish(),
      configurationId: z.string().nullish(),
      contentHint: z
        .object({
          type: z.string().nullish(),
          integrationConfigurationId: z.string().nullish(),
          storeId: z.string().nullish(),
        })
        .nullish(),
    }),
  ),
  hiddenProductionEnvCount: z.number().nullish(),
  pagination: z.object({ next: z.number().nullish() }).nullish(),
});

type ListedEntry = z.infer<typeof projectEnvSchema>['envs'][number];

const systemOrSharedTypes = new Set(['system', 'shared']);

function isManagedByIntegration({ configurationId, contentHint }: ListedEntry) {
  return Boolean(
    configurationId ||
    contentHint?.integrationConfigurationId ||
    contentHint?.storeId ||
    contentHint?.type?.startsWith('integration-'),
  );
}

const readFailure = 'Reading the environment variables of the Vercel project failed';

/**
 * The entries of the project's list, from the API's JSON response. A list that is not complete
 * in one response, or that hides Production variables, stops the sync, since a variable left
 * unread could be one the sync cannot overwrite.
 */
export function parseProjectEnv(body: unknown): ProjectEnvEntry[] {
  const result = projectEnvSchema.safeParse(body);
  if (!result.success) {
    throw new Error(`${readFailure}: the response is not a list of variables.`);
  }
  const { envs, hiddenProductionEnvCount, pagination } = result.data;
  if (pagination?.next != null) {
    throw new Error(`${readFailure}: the list spans more than one page.`);
  }
  if (hiddenProductionEnvCount != null && hiddenProductionEnvCount > 0) {
    throw new Error(
      `${readFailure}: the list hides ${hiddenProductionEnvCount} Production variables.`,
    );
  }
  return envs.map((entry) => ({
    key: entry.key,
    targets: typeof entry.target === 'string' ? [entry.target] : (entry.target ?? []),
    branchScoped: Boolean(entry.gitBranch),
    inCustomEnvironment: (entry.customEnvironmentIds ?? []).length > 0,
    managedByIntegration: isManagedByIntegration(entry),
    systemOrShared: Boolean(entry.system) || systemOrSharedTypes.has(entry.type ?? ''),
  }));
}

function required(env: StepEnv, name: string) {
  const value = env[name];
  if (!value) {
    throw new Error(`${readFailure}: ${name} is not set.`);
  }
  return value;
}

/** How long the read may take before it stops, so a stalled API cannot hold the deployment queue. */
const requestTimeoutMs = 30_000;

/**
 * Reads the environment variables of the project VERCEL_PROJECT_ID, with the token VERCEL_TOKEN.
 * The token goes in the request's header only. Like the Vercel CLI, the request names
 * VERCEL_ORG_ID as the team only when it is a team's ID, since a personal account is addressed
 * without one. Every failure, a timeout among them, is reported by its kind only.
 */
export async function readProjectEnv(
  env: StepEnv,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = requestTimeoutMs,
) {
  const token = required(env, 'VERCEL_TOKEN');
  const projectId = required(env, 'VERCEL_PROJECT_ID');
  const orgId = required(env, 'VERCEL_ORG_ID');
  const url = new URL(`https://api.vercel.com/v10/projects/${encodeURIComponent(projectId)}/env`);
  if (orgId.startsWith('team_')) {
    url.searchParams.set('teamId', orgId);
  }
  const incomplete = `${readFailure}: the request did not complete.`;
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, signal });
  } catch {
    throw new Error(incomplete);
  }
  if (!response.ok) {
    throw new Error(`${readFailure}: Vercel answered with HTTP ${response.status}.`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(signal.aborted ? incomplete : `${readFailure}: the response is not JSON.`);
  }
  return parseProjectEnv(body);
}

/** Names joined as "a", "a and b" or "a, b and c". */
function listed(names: readonly string[]) {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join('');
}

/** Why `vercel env add --force` may not overwrite this Production entry; empty for a plain one. */
function entryReasons(entry: ProjectEnvEntry) {
  const reasons: string[] = [];
  if (entry.managedByIntegration) {
    reasons.push('managed by an integration');
  }
  if (entry.systemOrShared) {
    reasons.push('a system or shared variable');
  }
  const otherTargets = [...new Set(entry.targets)].filter((t) => t !== vercelEnvironment);
  if (otherTargets.length > 0) {
    reasons.push(`one entry for ${listed([vercelEnvironment, ...otherTargets])}`);
  }
  if (entry.inCustomEnvironment) {
    reasons.push('one entry for production and a custom environment');
  }
  if (entry.branchScoped) {
    reasons.push('scoped to a Git branch');
  }
  return reasons;
}

export type UnwritableName = { name: string; reasons: string[] };

/**
 * The names, among those about to be written, that have a Production entry other than one plain
 * entry for Production alone, each with its reasons, in the order given. A variable of the same
 * name in other environments only, such as Development or Preview, does not stop the write.
 */
export function unwritableNames(
  names: readonly string[],
  entries: readonly ProjectEnvEntry[],
): UnwritableName[] {
  return names.flatMap((name) => {
    const reasons = entries
      .filter((entry) => entry.key === name && entry.targets.includes(vercelEnvironment))
      .flatMap(entryReasons);
    return reasons.length > 0 ? [{ name, reasons: [...new Set(reasons)] }] : [];
  });
}

export type SyncOutput = {
  log: (line: string) => void;
  error: (line: string) => void;
};

export type VercelSync = {
  plan: SyncPlan;
  /** Prints what would be written, by name and kind only, and writes nothing. */
  dryRun: boolean;
  /** The Vercel CLI version `write` runs; a real run needs one such as 1.2.3. */
  cliVersion: string;
  readProjectEnv: () => Promise<readonly ProjectEnvEntry[]>;
  /** Runs `vercel` with these arguments and the value on standard input; resolves to its exit code. */
  write: (args: readonly string[], input: string) => Promise<number>;
  output: SyncOutput;
};

/** The settings that stop the sync before the project is read: the plan's, then the CLI's. */
function settingErrors({ plan, dryRun, cliVersion }: VercelSync) {
  const errors = [...plan.errors];
  if (!dryRun && !/^\d+\.\d+\.\d+$/.test(cliVersion)) {
    errors.push('VERCEL_CLI_VERSION must be a version such as 1.2.3.');
  }
  return errors;
}

/** The reasons the sync stops before its first write; empty when it may write. */
async function reasonsToStop(sync: VercelSync) {
  const errors = settingErrors(sync);
  if (errors.length > 0) {
    return errors;
  }
  let entries: readonly ProjectEnvEntry[];
  try {
    entries = await sync.readProjectEnv();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [reason, 'Nothing was written.'];
  }
  const unwritable = unwritableNames(
    sync.plan.upload.map((value) => value.name),
    entries,
  );
  if (unwritable.length > 0) {
    const described = unwritable.map(({ name, reasons }) => `${name} (${reasons.join('; ')})`);
    return [
      `These names have a Production entry on the Vercel project that \`vercel env add --force\` may not overwrite: ${described.join(', ')}.`,
      'Remove those entries on the Vercel project, or split them so each name has one entry for Production alone (see .docs/decisions/0022-integration-managed-variables.md); nothing was written.',
    ];
  }
  return [];
}

/**
 * Copies the planned values and resolves to the exit code. The plan's errors, a missing CLI
 * version, a failed read of the project's variables and a Production entry the sync may not
 * overwrite each stop the sync before the first write; the dry run makes the same checks except
 * the CLI version, which only a write uses.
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

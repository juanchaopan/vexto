// The Neon project, branch, database and optional object storage settings of each deployment
// target, as written in scripts/neon-targets.json, and the Neon CLI commands that fetch a
// target's connection string and branch storage credentials. Secrets are read from the CLI's
// standard output into process memory and are never part of a message, a command line or a file.
import { z } from 'zod';
import type { StorageSettings } from '../../src/lib/storage/object-storage.ts';

// pnpm commands reach the shell as one command line (see node-tools.ts), so every value that
// goes on it is limited to characters a shell reads as part of one plain word, and none may
// start with '-', which the CLI would read as an option.
const neonId = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'must be a Neon ID of lower-case letters, digits and "-"');
const plainWordPattern = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const databaseName = z
  .string()
  .regex(plainWordPattern, 'must be a database name of letters, digits, "_", "-"');
const credentialNameSchema = z
  .string()
  .regex(plainWordPattern, 'must be a credential name of letters, digits, "_", "-"');
const bucketName = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/,
    'must be a bucket name of lower-case letters, digits, "." and "-"',
  );
const httpsEndpoint = z.url().refine((value) => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}, 'must be an https URL without embedded credentials');
const targetName = z
  .string()
  .regex(/^[a-z][a-z0-9-]*$/, 'must be a target name of lower-case letters, digits and "-"');

const neonStorageTargetSchema = z.strictObject({
  bucket: bucketName,
  endpoint: httpsEndpoint,
  region: neonId,
  credentialName: credentialNameSchema,
});

const neonTargetSchema = z.strictObject({
  projectId: neonId,
  branchId: neonId,
  /** Left out when the branch has a single database, which the CLI then picks. */
  database: databaseName.optional(),
  /** Non-secret object storage location and credential name for offline article import. */
  storage: neonStorageTargetSchema.optional(),
});

const neonTargetsSchema = z
  .record(targetName, neonTargetSchema)
  .refine((targets) => Object.keys(targets).length > 0, 'must name at least one target');

export type NeonStorageTarget = z.infer<typeof neonStorageTargetSchema>;
export type NeonTarget = z.infer<typeof neonTargetSchema>;
export type NeonTargets = Readonly<Record<string, NeonTarget>>;

const cliVersion = /^\d+\.\d+\.\d+$/;
const nonEmptyNoWhitespace = (value: string) => value.length > 0 && !/\s/.test(value);

const credentialSummarySchema = z.object({
  token_id: z.string(),
  name: z.string(),
  scopes: z.array(z.string()),
});

const revealedCredentialSchema = z.object({
  token_id: z.string(),
  s3_secret_access_key: z.string(),
});

function describeIssues(error: z.ZodError) {
  return error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
    .join('; ');
}

function requireCliVersion(version: string | undefined): string {
  if (!version || !cliVersion.test(version)) {
    throw new Error('NEON_CLI_VERSION must be a version such as 1.2.3.');
  }
  return version;
}

/** Reads the JSON of scripts/neon-targets.json: `{ "<target>": { projectId, branchId, database?, storage? } }`. */
export function parseNeonTargets(json: string): NeonTargets {
  const result = neonTargetsSchema.safeParse(JSON.parse(json));
  if (!result.success) {
    throw new Error(`The Neon targets configuration is invalid: ${describeIssues(result.error)}.`);
  }
  return result.data;
}

/** The target of that name; an unknown name fails with the names the configuration has. */
export function neonTarget(targets: NeonTargets, name: string): NeonTarget {
  const target = Object.hasOwn(targets, name) ? targets[name] : undefined;
  if (!target) {
    const known = Object.keys(targets).join(', ');
    throw new Error(`Unknown target ${JSON.stringify(name)}; the configured targets are ${known}.`);
  }
  return target;
}

/** Returns the target's non-secret object storage configuration, or throws if unconfigured. */
export function requireTargetStorage(target: NeonTarget, name: string): NeonStorageTarget {
  if (!target.storage) {
    throw new Error(
      `Target ${JSON.stringify(name)} has no storage configuration in scripts/neon-targets.json.`,
    );
  }
  return target.storage;
}

/**
 * The pnpm arguments that print the target's direct connection string through the Neon CLI.
 * pnpm runs silently, so the CLI's line is the whole standard output; the CLI writes its own
 * messages to standard error. Analytics are off, so the command is not reported to Neon.
 */
export function connectionStringArgs(version: string | undefined, target: NeonTarget) {
  const validVersion = requireCliVersion(version);
  const database = target.database ? ['--database-name', target.database] : [];
  return [
    '--silent',
    'dlx',
    `neonctl@${validVersion}`,
    'connection-string',
    target.branchId,
    '--project-id',
    target.projectId,
    ...database,
    '--no-analytics',
  ];
}

/**
 * The pnpm arguments that list the target branch's Neon storage credentials as JSON, without
 * analytics.
 */
export function storageCredentialsListArgs(version: string | undefined, target: NeonTarget) {
  const validVersion = requireCliVersion(version);
  return [
    '--silent',
    'dlx',
    `neonctl@${validVersion}`,
    'credentials',
    'list',
    '--project-id',
    target.projectId,
    '--branch',
    target.branchId,
    '-o',
    'json',
    '--no-analytics',
  ];
}

/**
 * The pnpm arguments that reveal one Neon branch storage credential as JSON, without analytics.
 * `tokenId` is validated as a plain shell word that never starts with `-`.
 */
export function storageCredentialRevealArgs(
  version: string | undefined,
  target: NeonTarget,
  tokenId: string,
) {
  const validVersion = requireCliVersion(version);
  if (!plainWordPattern.test(tokenId)) {
    throw new Error('The Neon storage token ID is invalid.');
  }
  return [
    '--silent',
    'dlx',
    `neonctl@${validVersion}`,
    'credentials',
    'reveal',
    tokenId,
    '--project-id',
    target.projectId,
    '--branch',
    target.branchId,
    '-o',
    'json',
    '--no-analytics',
  ];
}

/**
 * The connection string in the CLI's standard output. Anything other than one PostgreSQL URL
 * fails with a message that does not repeat the output, since it may hold the password.
 */
export function readConnectionString(stdout: string) {
  const text = stdout.trim();
  let protocol = '';
  try {
    protocol = new URL(text).protocol;
  } catch {
    protocol = '';
  }
  if (/\s/.test(text) || !['postgres:', 'postgresql:'].includes(protocol)) {
    throw new Error('The Neon CLI did not print a PostgreSQL connection string.');
  }
  return text;
}

/**
 * Finds the credential matching `credentialName` with `storage:write` scope from the JSON array
 * printed by `neonctl credentials list -o json` and returns its validated `token_id`. Error
 * messages never include CLI output or token values.
 */
export function parseStorageTokenId(stdout: string, credentialName: string): string {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(stdout);
  } catch {
    throw new Error('The Neon CLI did not print a valid storage credentials list.');
  }
  const result = z.array(credentialSummarySchema).safeParse(parsedJson);
  if (!result.success) {
    throw new Error('The Neon CLI did not print a valid storage credentials list.');
  }
  const matches = result.data.filter(
    (entry) => entry.name === credentialName && entry.scopes.includes('storage:write'),
  );
  if (matches.length === 0) {
    throw new Error(
      `No Neon storage credential named ${JSON.stringify(credentialName)} with storage:write scope was found.`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `More than one Neon storage credential named ${JSON.stringify(credentialName)} has storage:write scope.`,
    );
  }
  const tokenId = matches[0].token_id;
  if (!plainWordPattern.test(tokenId)) {
    throw new Error('The Neon CLI returned an invalid storage token ID.');
  }
  return tokenId;
}

/**
 * Parses the JSON object printed by `neonctl credentials reveal -o json` into S3 storage settings
 * in memory. Error messages never include CLI output or secret values.
 */
export function parseStorageCredentials(
  stdout: string,
  storage: NeonStorageTarget,
): StorageSettings {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(stdout);
  } catch {
    throw new Error('The Neon CLI did not print valid storage credentials.');
  }
  const result = revealedCredentialSchema.safeParse(parsedJson);
  if (
    !result.success ||
    !nonEmptyNoWhitespace(result.data.token_id) ||
    !nonEmptyNoWhitespace(result.data.s3_secret_access_key)
  ) {
    throw new Error('The Neon CLI did not print valid storage credentials.');
  }
  return {
    endpoint: storage.endpoint,
    region: storage.region,
    bucket: storage.bucket,
    accessKeyId: result.data.token_id,
    secretAccessKey: result.data.s3_secret_access_key,
  };
}

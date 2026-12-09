// Decisions and gcloud arguments for emptying a target's Artifact Registry Docker repository
// after Cloud Run has been updated. Cloud Run copies deployed images into its own managed
// storage, so removing every image and tag immediately keeps repository storage usage at zero.
import { z } from 'zod';
import type { GcloudOptions, GcloudResult } from './gcloud.ts';
import { artifactRepositoryPath, type GoogleCloudTarget } from './google-cloud.ts';

const dockerImagePathPattern = /^[A-Za-z0-9_./-]+$/;
const dockerDigestPattern = /^sha256:[0-9a-f]{64}$/;

const dockerImageListSchema = z.array(
  z.object({
    package: z.string(),
    version: z.string(),
  }),
);

export type GcloudRunner = (
  args: readonly string[],
  options?: GcloudOptions,
) => Promise<GcloudResult>;

export type DockerImageCleanupResult = {
  listed: number;
  deleted: number;
};

type FailedDeletion = {
  digest: string;
  code: number;
};

export function listDockerImagesArgs(target: GoogleCloudTarget): string[] {
  return [
    'artifacts',
    'docker',
    'images',
    'list',
    artifactRepositoryPath(target),
    '--include-tags',
    '--format=json',
  ];
}

function isValidImagePackage(imagePackage: string, prefix: string): boolean {
  if (!imagePackage.startsWith(prefix) || !dockerImagePathPattern.test(imagePackage)) {
    return false;
  }
  const segments = imagePackage.slice(prefix.length).split('/');
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * Parses the JSON output of `gcloud artifacts docker images list --include-tags --format=json`
 * into deduplicated `<package>@<version>` image digests belonging to `repositoryPath`.
 */
export function parseDockerImages(listOutput: string, repositoryPath: string): string[] {
  if (listOutput.trim() === '') {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(listOutput);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Artifact Registry image list is not valid JSON: ${detail}`);
  }
  const result = dockerImageListSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues.map((issue) =>
      [issue.path.join('.'), issue.message].filter(Boolean).join(' '),
    );
    throw new Error(`Artifact Registry image list has an unexpected shape: ${issues.join('; ')}.`);
  }
  const prefix = `${repositoryPath}/`;
  const digests = new Set<string>();
  for (const { package: imagePackage, version } of result.data) {
    if (!isValidImagePackage(imagePackage, prefix)) {
      throw new Error(
        `Artifact Registry image package is invalid or outside ${repositoryPath}: "${imagePackage}".`,
      );
    }
    if (!dockerDigestPattern.test(version)) {
      throw new Error(
        `Artifact Registry image digest is invalid for "${imagePackage}": "${version}".`,
      );
    }
    digests.add(`${imagePackage}@${version}`);
  }
  return [...digests];
}

export function deleteDockerImageArgs(imageDigest: string): string[] {
  return ['artifacts', 'docker', 'images', 'delete', imageDigest, '--delete-tags', '--quiet'];
}

async function listDockerDigests(
  target: GoogleCloudTarget,
  repositoryPath: string,
  runGcloud: GcloudRunner,
  action: string,
): Promise<string[]> {
  const { code, output } = await runGcloud(listDockerImagesArgs(target), { captureOutput: true });
  if (code !== 0) {
    throw new Error(
      `${action} Artifact Registry images in ${repositoryPath} failed (gcloud exited with ${code}).`,
    );
  }
  return parseDockerImages(output, repositoryPath);
}

/**
 * Lists and deletes every Docker image digest (and its tags) in the target's Artifact Registry
 * repository. Continues deleting remaining digests if one fails, then re-lists once so concurrent
 * deletions (for example, from the 1-hour fallback cleanup policy) are tolerated idempotently.
 */
export async function cleanupDockerImages(
  target: GoogleCloudTarget,
  runGcloud: GcloudRunner,
): Promise<DockerImageCleanupResult> {
  const repositoryPath = artifactRepositoryPath(target);
  const digests = await listDockerDigests(target, repositoryPath, runGcloud, 'Listing');
  if (digests.length === 0) {
    return { listed: 0, deleted: 0 };
  }

  let deleted = 0;
  const failures: FailedDeletion[] = [];
  for (const digest of digests) {
    const { code } = await runGcloud(deleteDockerImageArgs(digest));
    if (code === 0) {
      deleted += 1;
    } else {
      failures.push({ digest, code });
    }
  }

  if (failures.length === 0) {
    return { listed: digests.length, deleted };
  }

  const remaining = await listDockerDigests(target, repositoryPath, runGcloud, 'Re-listing');
  if (remaining.length === 0) {
    return { listed: digests.length, deleted };
  }

  const failedSummary = failures.map(({ digest, code }) => `${digest} (exit ${code})`).join(', ');
  throw new Error(
    `Cleaning up ${repositoryPath} deleted ${deleted} image(s) with ${failures.length} failure(s) [${failedSummary}]; remaining image(s): ${remaining.join(', ')}.`,
  );
}

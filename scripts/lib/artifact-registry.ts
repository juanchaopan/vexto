// Decisions and gcloud arguments for emptying a target's Artifact Registry Docker repository
// after Cloud Run has been updated. Cloud Run copies deployed images into its own managed
// storage, so removing every image and tag immediately keeps repository storage usage at zero.
import { z } from 'zod';
import { artifactRepositoryPath, type GoogleCloudTarget } from './google-cloud.ts';

const dockerImagePathPattern = /^[A-Za-z0-9_./-]+$/;
const dockerDigestPattern = /^sha256:[0-9a-f]{64}$/;

const dockerImageListSchema = z.array(
  z.object({
    package: z.string(),
    version: z.string(),
  }),
);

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
  const seen = new Set<string>();
  const digests: string[] = [];
  for (const { package: imagePackage, version } of result.data) {
    if (
      !imagePackage.startsWith(prefix) ||
      imagePackage.length === prefix.length ||
      !dockerImagePathPattern.test(imagePackage) ||
      imagePackage.split('/').includes('..')
    ) {
      throw new Error(
        `Artifact Registry image package is invalid or outside ${repositoryPath}: "${imagePackage}".`,
      );
    }
    if (!dockerDigestPattern.test(version)) {
      throw new Error(
        `Artifact Registry image digest is invalid for "${imagePackage}": "${version}".`,
      );
    }
    const imageDigest = `${imagePackage}@${version}`;
    if (!seen.has(imageDigest)) {
      seen.add(imageDigest);
      digests.push(imageDigest);
    }
  }
  return digests;
}

export function deleteDockerImageArgs(imageDigest: string): string[] {
  return ['artifacts', 'docker', 'images', 'delete', imageDigest, '--delete-tags', '--quiet'];
}

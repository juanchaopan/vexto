// Removes every Docker image and tag from a target's Artifact Registry repository after
// Cloud Run has been updated. Cloud Run copies the deployed image into its own storage, so
// emptying the repository keeps Artifact Registry storage usage at zero.
//
// Usage: node scripts/cleanup-artifact-registry.ts
// Reads from its environment:
//   GCP_PROJECT_ID, GCP_REGION  the target's Google Cloud project and region
// gcloud must be logged in with an account that may list and delete images in the repository.
import {
  deleteDockerImageArgs,
  listDockerImagesArgs,
  parseDockerImages,
} from './lib/artifact-registry.ts';
import { gcloud } from './lib/gcloud.ts';
import { artifactRepositoryPath, parseGoogleCloudTarget } from './lib/google-cloud.ts';

try {
  const target = parseGoogleCloudTarget({
    projectId: process.env.GCP_PROJECT_ID,
    region: process.env.GCP_REGION,
  });
  const repositoryPath = artifactRepositoryPath(target);
  const { code: listCode, output } = await gcloud(listDockerImagesArgs(target), {
    captureOutput: true,
  });
  if (listCode !== 0) {
    throw new Error(
      `Listing Artifact Registry images in ${repositoryPath} failed (gcloud exited with ${listCode}).`,
    );
  }
  const digests = parseDockerImages(output, repositoryPath);
  if (digests.length === 0) {
    console.log(`No Docker images found in ${repositoryPath}; nothing to delete.`);
  } else {
    for (const digest of digests) {
      console.log(`Deleting ${digest}...`);
      const { code: deleteCode } = await gcloud(deleteDockerImageArgs(digest));
      if (deleteCode !== 0) {
        throw new Error(`Deleting ${digest} failed (gcloud exited with ${deleteCode}).`);
      }
    }
    console.log(
      `Deleted ${digests.length} Docker image${digests.length === 1 ? '' : 's'} from ${repositoryPath}.`,
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

// Removes every Docker image and tag from a target's Artifact Registry repository after
// Cloud Run has been updated. Cloud Run copies the deployed image into its own storage, so
// emptying the repository keeps Artifact Registry storage usage at zero.
//
// Usage: node scripts/cleanup-artifact-registry.ts
// Reads from its environment:
//   GCP_PROJECT_ID, GCP_REGION  the target's Google Cloud project and region
// gcloud must be logged in with an account that may list and delete images in the repository.
import { cleanupDockerImages } from './lib/artifact-registry.ts';
import { gcloud } from './lib/gcloud.ts';
import { artifactRepositoryPath, parseGoogleCloudTarget } from './lib/google-cloud.ts';

try {
  const target = parseGoogleCloudTarget({
    projectId: process.env.GCP_PROJECT_ID,
    region: process.env.GCP_REGION,
  });
  const repositoryPath = artifactRepositoryPath(target);
  const { listed, deleted } = await cleanupDockerImages(target, gcloud);
  if (listed === 0) {
    console.log(`No Docker images found in ${repositoryPath}; nothing to delete.`);
  } else if (deleted === listed) {
    console.log(
      `Deleted ${deleted} Docker image${deleted === 1 ? '' : 's'} from ${repositoryPath}.`,
    );
  } else {
    console.log(
      `Cleaned up ${repositoryPath}: deleted ${deleted} of ${listed} listed Docker image(s); repository is now empty.`,
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

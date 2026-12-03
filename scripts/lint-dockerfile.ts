// Lints Dockerfiles with hadolint inside a pinned Docker image, so local runs and CI check the
// same rules (including ShellCheck for RUN instructions) without installing hadolint on the host.
// Usage: node scripts/lint-dockerfile.ts [files...]
//   default: every Dockerfile and *.Dockerfile in the repository
import {
  buildHadolintArgs,
  discoverDockerfiles,
  resolveDockerfilePaths,
} from './lib/dockerfile-lint.ts';
import { repoRoot, run } from './lib/node-tools.ts';

const HADOLINT_IMAGE =
  'ghcr.io/hadolint/hadolint:v2.15.1@sha256:32dac94127fd60b7b7e3fbfc65e1383b9b5e25c9bfd7b8536de7a539fe68a12d';

const requested = process.argv.slice(2);
let files: string[];
try {
  files =
    requested.length > 0
      ? resolveDockerfilePaths(repoRoot, requested)
      : discoverDockerfiles(repoRoot);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

if (files.length === 0) {
  console.log('No Dockerfiles; nothing to lint.');
  process.exit(0);
}

try {
  process.exitCode = await run('docker', buildHadolintArgs(repoRoot, HADOLINT_IMAGE, files));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
    console.error('docker is not installed or not on PATH.');
    process.exitCode = 1;
  } else {
    throw error;
  }
}

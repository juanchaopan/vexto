// Runs the end-to-end tests inside the pinned Playwright Linux container, so local runs and CI
// use the same browsers, fonts and screenshot baselines. The application runs against its own
// throwaway PostgreSQL and S3Mock containers (scripts/lib/test-services.ts), which share a Docker
// network with the Playwright container and are removed when the run ends.
// Usage: node scripts/test-e2e.ts [playwright test arguments...]
//
// The repository is mounted at /work. Linux dependencies live in named Docker volumes locally, or
// in host cache bind-mounts when E2E_CACHE_DIR is set (CI), so the host's node_modules stays
// untouched and later runs reuse installed packages when the lockfile has not changed; the build
// output lives in an anonymous volume that is removed with the container.
//
// Signing in goes through the local Clerk stand-in (e2e/support/clerk-double.ts) with fake keys,
// so end-to-end tests never require external Clerk credentials or network access.
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { readManifest, repoRoot, run } from './lib/node-tools.ts';
import { startTestServices } from './lib/test-services.ts';

// The image version must equal the installed @playwright/test version; the digest pins the image.
const PLAYWRIGHT_IMAGE =
  'mcr.microsoft.com/playwright:v1.65.1-noble@sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579';

// The name the tests address the application by, mapped to the container's loopback address.
// Clerk keeps part of its session in a cookie for the site's registrable domain, and WebKit on
// Linux refuses such a cookie for a bare `localhost`, so the name has a dot.
const APP_HOST = 'vexto.localhost';

const imageVersion = /:v([^-@]+)-/.exec(PLAYWRIGHT_IMAGE)?.[1];
const installedVersion = readManifest('@playwright/test').version;
if (imageVersion !== installedVersion) {
  console.error(
    `The Playwright image is v${imageVersion} but @playwright/test is ${installedVersion}; ` +
      'update the image tag and digest in scripts/test-e2e.ts together with the package.',
  );
  process.exit(1);
}

const project = readManifest().name;
const containerName = `${project}-e2e-${randomBytes(4).toString('hex')}`;

// On Linux and macOS the container hands the files it writes back to the calling user.
const ownerEnv =
  typeof process.getuid === 'function' && typeof process.getgid === 'function'
    ? ['--env', `HOST_UID=${process.getuid()}`, '--env', `HOST_GID=${process.getgid()}`]
    : [];
const ciEnv = process.env.CI ? ['--env', `CI=${process.env.CI}`] : [];
const colorEnv = process.stdout.isTTY ? ['--env', 'FORCE_COLOR=1'] : [];

const cacheDirEnv = process.env.E2E_CACHE_DIR?.trim();
let dependencyMounts: string[];
let cacheEnv: string[];
if (cacheDirEnv) {
  const cacheDir = path.resolve(cacheDirEnv);
  const nodeModulesCache = path.join(cacheDir, 'node_modules');
  const pnpmCache = path.join(cacheDir, 'pnpm');
  mkdirSync(nodeModulesCache, { recursive: true });
  mkdirSync(pnpmCache, { recursive: true });
  dependencyMounts = [
    '--volume',
    `${nodeModulesCache}:/work/node_modules`,
    '--volume',
    `${pnpmCache}:/pnpm`,
  ];
  cacheEnv = ['--env', 'E2E_CHOWN_CACHE=1'];
} else {
  dependencyMounts = [
    '--volume',
    `${project}-e2e-node-modules:/work/node_modules`,
    '--volume',
    `${project}-e2e-pnpm:/pnpm`,
  ];
  cacheEnv = [];
}

const services = await startTestServices({ onNetwork: true });

// The services' values reach the container by name only: docker copies each value from its own
// environment, so none of them appears on the command line.
const passedEnvArgs = Object.keys(services.networkEnv).flatMap((name) => ['--env', name]);

const dockerArgs = [
  'run',
  '--rm',
  '--init',
  '--ipc=host',
  '--name',
  containerName,
  '--network',
  services.network ?? '',
  '--add-host',
  `${APP_HOST}:127.0.0.1`,
  '--volume',
  `${repoRoot}:/work`,
  ...dependencyMounts,
  '--volume',
  '/work/.next',
  '--workdir',
  '/work',
  '--env',
  'E2E_CONTAINER=1',
  '--env',
  `E2E_HOST=${APP_HOST}`,
  ...passedEnvArgs,
  ...cacheEnv,
  ...ciEnv,
  ...colorEnv,
  ...ownerEnv,
  PLAYWRIGHT_IMAGE,
  'node',
  'scripts/e2e-in-container.ts',
  ...process.argv.slice(2),
];

// An interrupted run still removes its container; the services' containers are removed by
// Testcontainers' reaper once this process is gone.
const removeContainer = () => {
  void run('docker', ['rm', '--force', containerName]);
};
process.on('SIGINT', removeContainer);
process.on('SIGTERM', removeContainer);

try {
  process.exitCode = await run('docker', dockerArgs, {
    env: { ...process.env, ...services.networkEnv },
  });
} finally {
  await services.stop();
}

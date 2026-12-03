// Runs inside the Playwright container that scripts/test-e2e.ts starts: installs or reuses the
// cached Linux dependencies, builds the application against the local Clerk stand-in ports, and
// runs Playwright, which starts the OpenAI and Clerk stand-ins and the built application.
// Usage: node scripts/e2e-in-container.ts [playwright test arguments...]
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  buildDepsStamp,
  clearDepsStamp,
  hasValidDepsCache,
  writeDepsStamp,
} from './lib/e2e-cache.ts';
import { freePort, readManifest, repoRoot, run, runPackageBin } from './lib/node-tools.ts';

if (process.env.E2E_CONTAINER !== '1') {
  console.error('This script runs inside the Playwright container; use `task test-e2e`.');
  process.exit(1);
}

const host = process.env.E2E_HOST;
if (!host) {
  console.error('E2E_HOST is not set; use `task test-e2e`.');
  process.exit(1);
}

// Fake Clerk keys for the container's local host (publishable key encodes `<host>$`) so neither
// `next build` nor `next start` falls back to real keys from .env.local or reaches Clerk's cloud.
const E2E_CLERK_PUBLISHABLE_KEY = `pk_test_${Buffer.from(`${host}$`).toString('base64').replace(/=+$/, '')}`;
const E2E_CLERK_SECRET_KEY = 'sk_test_e2e_not_a_real_key';

// Both directories sit in the cache mount at /pnpm, so later runs reuse them.
const pnpmPrefix = '/pnpm/tool';
const pnpmStore = '/pnpm/store';
const pnpm = path.join(pnpmPrefix, 'bin', 'pnpm');
const pnpmVersion = readManifest().packageManager?.replace(/^pnpm@/, '');

if (!pnpmVersion) {
  console.error('package.json has no packageManager pnpm version.');
  process.exit(1);
}

const baseEnv: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: `${path.join(pnpmPrefix, 'bin')}:${process.env.PATH ?? ''}`,
  NEXT_TELEMETRY_DISABLED: '1',
};

function installedPnpmVersion() {
  if (!existsSync(pnpm)) {
    return '';
  }
  try {
    return execFileSync(pnpm, ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

// Files written into the mounted repository (and the CI cache bind-mounts when updated) belong to
// root inside the container; hand them back to the calling user when the host is Linux or macOS.
async function handBackOutputs(chownCache: boolean) {
  const { HOST_UID: uid, HOST_GID: gid } = process.env;
  if (!uid || !gid) {
    return;
  }
  const outputs = ['test-results', 'playwright-report', 'e2e'].filter((dir) => existsSync(dir));
  if (chownCache && process.env.E2E_CHOWN_CACHE === '1') {
    for (const dir of ['/work/node_modules', '/pnpm']) {
      if (existsSync(dir)) {
        outputs.push(dir);
      }
    }
  }
  if (outputs.length > 0) {
    await run('chown', ['-R', `${uid}:${gid}`, ...outputs]);
  }
}

/** `count` distinct free loopback ports: the application, OpenAI stand-in and Clerk stand-in. */
async function distinctFreePorts(count: number): Promise<number[]> {
  const ports = new Set<number>();
  while (ports.size < count) {
    ports.add(await freePort());
  }
  return [...ports];
}

const requiredHost: string = host;
const requiredPnpmVersion: string = pnpmVersion;

let wroteCache = false;

async function runInContainer(): Promise<number> {
  if (installedPnpmVersion() !== requiredPnpmVersion) {
    wroteCache = true;
    const code = await run(
      'npm',
      ['install', '--global', '--prefix', pnpmPrefix, `pnpm@${requiredPnpmVersion}`],
      { env: baseEnv },
    );
    if (code !== 0) {
      return code;
    }
  }

  const expectedStamp = buildDepsStamp(repoRoot, {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    pnpmVersion: requiredPnpmVersion,
  });
  const nodeModulesDir = path.join(repoRoot, 'node_modules');
  if (hasValidDepsCache(nodeModulesDir, expectedStamp)) {
    console.log('Reusing cached container dependencies.');
  } else {
    wroteCache = true;
    clearDepsStamp(nodeModulesDir);
    const code = await run(
      pnpm,
      [
        'install',
        '--frozen-lockfile',
        '--store-dir',
        pnpmStore,
        '--config.confirm-modules-purge=false',
      ],
      { env: baseEnv },
    );
    if (code !== 0) {
      return code;
    }
    writeDepsStamp(nodeModulesDir, expectedStamp);
  }

  const [appPort, openAiPort, clerkPort] = await distinctFreePorts(3);
  const clerkHostURL = `http://${requiredHost}:${clerkPort}`;
  const clerkEnv: Record<string, string> = {
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: E2E_CLERK_PUBLISHABLE_KEY,
    CLERK_SECRET_KEY: E2E_CLERK_SECRET_KEY,
    CLERK_API_URL: `http://127.0.0.1:${clerkPort}`,
    NEXT_PUBLIC_CLERK_PROXY_URL: clerkHostURL,
    NEXT_PUBLIC_CLERK_JS_URL: `${clerkHostURL}/clerk.browser.js`,
    NEXT_PUBLIC_CLERK_UI_URL: `${clerkHostURL}/clerk.ui.js`,
    NEXT_PUBLIC_CLERK_TELEMETRY_DISABLED: '1',
  };

  const buildEnv = { ...baseEnv, ...clerkEnv };
  const buildCode = await run(pnpm, ['exec', 'next', 'build'], { env: buildEnv });
  if (buildCode !== 0) {
    return buildCode;
  }

  const testEnv: NodeJS.ProcessEnv = {
    ...buildEnv,
    E2E_PORT: String(appPort),
    E2E_OPENAI_PORT: String(openAiPort),
    E2E_CLERK_PORT: String(clerkPort),
  };
  return runPackageBin('@playwright/test', 'playwright', ['test', ...process.argv.slice(2)], {
    env: testEnv,
  });
}

let exitCode = 1;
try {
  exitCode = await runInContainer();
} finally {
  await handBackOutputs(wroteCache);
}

process.exit(exitCode);

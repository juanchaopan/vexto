// Fingerprints the inputs that determine container node_modules contents so scripts/e2e-in-container.ts
// skips `pnpm install` when the cached dependencies already match the current lockfile and runtime.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const E2E_DEPS_STAMP_FILE = '.vexto-e2e-deps.json';

export const E2E_DEPS_INPUT_FILES = [
  'pnpm-lock.yaml',
  'package.json',
  'pnpm-workspace.yaml',
] as const;

export type DepsCacheMeta = {
  nodeVersion: string;
  platform: string;
  arch: string;
  pnpmVersion: string;
};

export type DepsCacheStamp = DepsCacheMeta & {
  fingerprint: string;
};

/** Computes a SHA-256 fingerprint from the lockfile, manifests and container runtime metadata. */
export function computeDepsFingerprint(rootDir: string, meta: DepsCacheMeta): string {
  const hash = createHash('sha256');
  hash.update(JSON.stringify(meta));
  hash.update('\0');
  for (const relativePath of E2E_DEPS_INPUT_FILES) {
    const fullPath = path.join(rootDir, relativePath);
    hash.update(relativePath);
    hash.update('\0');
    hash.update(readFileSync(fullPath));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/** Builds the expected stamp object for the current repository and container runtime. */
export function buildDepsStamp(rootDir: string, meta: DepsCacheMeta): DepsCacheStamp {
  return {
    ...meta,
    fingerprint: computeDepsFingerprint(rootDir, meta),
  };
}

/** Reads the cache stamp written in `nodeModulesDir`, or returns null when missing or unreadable. */
export function readDepsStamp(nodeModulesDir: string): DepsCacheStamp | null {
  const stampPath = path.join(nodeModulesDir, E2E_DEPS_STAMP_FILE);
  if (!existsSync(stampPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(stampPath, 'utf8')) as Partial<DepsCacheStamp>;
    if (
      typeof parsed.fingerprint !== 'string' ||
      typeof parsed.nodeVersion !== 'string' ||
      typeof parsed.platform !== 'string' ||
      typeof parsed.arch !== 'string' ||
      typeof parsed.pnpmVersion !== 'string'
    ) {
      return null;
    }
    return parsed as DepsCacheStamp;
  } catch {
    return null;
  }
}

/** True when `nodeModulesDir` has a pnpm install marker and a stamp matching `expected`. */
export function hasValidDepsCache(nodeModulesDir: string, expected: DepsCacheStamp): boolean {
  if (!existsSync(path.join(nodeModulesDir, '.modules.yaml'))) {
    return false;
  }
  const actual = readDepsStamp(nodeModulesDir);
  if (!actual) {
    return false;
  }
  return (
    actual.fingerprint === expected.fingerprint &&
    actual.nodeVersion === expected.nodeVersion &&
    actual.platform === expected.platform &&
    actual.arch === expected.arch &&
    actual.pnpmVersion === expected.pnpmVersion
  );
}

/** Records the current dependency cache stamp inside `nodeModulesDir`. */
export function writeDepsStamp(nodeModulesDir: string, stamp: DepsCacheStamp): void {
  const stampPath = path.join(nodeModulesDir, E2E_DEPS_STAMP_FILE);
  writeFileSync(stampPath, `${JSON.stringify(stamp, null, 2)}\n`, 'utf8');
}

/** Removes any existing dependency cache stamp inside `nodeModulesDir`. */
export function clearDepsStamp(nodeModulesDir: string): void {
  rmSync(path.join(nodeModulesDir, E2E_DEPS_STAMP_FILE), { force: true });
}

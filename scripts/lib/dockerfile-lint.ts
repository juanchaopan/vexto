// Discovers and validates Dockerfile paths for scripts/lint-dockerfile.ts and builds the Docker
// command line that runs hadolint against a read-only bind mount of the repository.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { normalizePath } from './path-patterns.ts';

const IGNORED_DIRS = new Set([
  '.git',
  '.models',
  '.next',
  '.vercel',
  'build',
  'coverage',
  'node_modules',
  'out',
  'playwright-report',
  'test-results',
]);

/** Whether a file name is a Dockerfile linted by hadolint (`Dockerfile` or `*.Dockerfile`). */
export function isDockerfileName(name: string) {
  return (
    name === 'Dockerfile' || (name.endsWith('.Dockerfile') && name.length > '.Dockerfile'.length)
  );
}

/** Recursively discovers Dockerfiles under `rootDir`, returning sorted repository-relative POSIX paths. */
export function discoverDockerfiles(rootDir: string) {
  const results: string[] = [];

  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          walk(fullPath);
        }
        continue;
      }
      if (entry.isFile() && isDockerfileName(entry.name)) {
        results.push(normalizePath(path.relative(rootDir, fullPath)));
      }
    }
  }

  walk(rootDir);
  return results.sort();
}

/**
 * Validates and normalizes caller-provided Dockerfile paths into repository-relative POSIX paths.
 * Rejects empty paths, option-like paths starting with `-`, and any path outside `rootDir`, and
 * deduplicates equivalent paths while preserving their first-seen order.
 */
export function resolveDockerfilePaths(rootDir: string, inputs: readonly string[]) {
  const seen = new Set<string>();
  const results: string[] = [];

  for (const input of inputs) {
    if (input.trim() === '') {
      throw new Error('Dockerfile path must not be empty.');
    }
    if (input.startsWith('-')) {
      throw new Error(`Dockerfile path must not start with "-": ${input}`);
    }
    const posixInput = input.replaceAll('\\', '/');
    const resolved = path.resolve(rootDir, posixInput);
    const relative = path.relative(rootDir, resolved);
    const normalized = normalizePath(relative);
    if (
      normalized === '' ||
      normalized.startsWith('/') ||
      path.isAbsolute(relative) ||
      normalized === '..' ||
      normalized.startsWith('../') ||
      normalized.split('/').includes('..')
    ) {
      throw new Error(`Dockerfile path must be inside the repository: ${input}`);
    }
    if (normalized.startsWith('-')) {
      throw new Error(`Dockerfile path must not start with "-": ${input}`);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      results.push(normalized);
    }
  }

  return results;
}

/** Builds the `docker` arguments that run hadolint against `files` mounted read-only at `/work`. */
export function buildHadolintArgs(rootDir: string, image: string, files: readonly string[]) {
  return [
    'run',
    '--rm',
    '--volume',
    `${rootDir}:/work:ro`,
    '--workdir',
    '/work',
    image,
    'hadolint',
    '--',
    ...files,
  ];
}

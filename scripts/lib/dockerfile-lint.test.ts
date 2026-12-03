import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildHadolintArgs,
  discoverDockerfiles,
  isDockerfileName,
  resolveDockerfilePaths,
} from './dockerfile-lint.ts';
import { repoRoot, withTempDir } from './node-tools.ts';

function parseRenovateRegex(pattern: string) {
  const match = /^\/(.+)\/$/.exec(pattern);
  if (!match) {
    throw new Error(`Expected slash-delimited regex, got: ${pattern}`);
  }
  return new RegExp(match[1]);
}

describe('isDockerfileName', () => {
  it('matches Dockerfile and *.Dockerfile names only', () => {
    expect(isDockerfileName('Dockerfile')).toBe(true);
    expect(isDockerfileName('worker.Dockerfile')).toBe(true);
    expect(isDockerfileName('app.dev.Dockerfile')).toBe(true);
    expect(isDockerfileName('.Dockerfile')).toBe(false);
    expect(isDockerfileName('Dockerfile.txt')).toBe(false);
    expect(isDockerfileName('worker.dockerfile')).toBe(false);
  });
});

describe('discoverDockerfiles', () => {
  it('finds Dockerfiles recursively while skipping ignored directories', async () => {
    await withTempDir('vexto-dockerfile-lint-', async (dir) => {
      mkdirSync(path.join(dir, 'services', 'api'), { recursive: true });
      mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
      mkdirSync(path.join(dir, '.next', 'cache'), { recursive: true });
      mkdirSync(path.join(dir, '.git'), { recursive: true });

      writeFileSync(path.join(dir, 'worker.Dockerfile'), 'FROM scratch\n');
      writeFileSync(path.join(dir, 'Dockerfile'), 'FROM scratch\n');
      writeFileSync(path.join(dir, 'services', 'api', 'Dockerfile'), 'FROM scratch\n');
      writeFileSync(path.join(dir, 'services', 'job.Dockerfile'), 'FROM scratch\n');
      writeFileSync(path.join(dir, 'README.md'), '# ignore\n');
      writeFileSync(path.join(dir, 'node_modules', 'pkg', 'Dockerfile'), 'FROM scratch\n');
      writeFileSync(path.join(dir, '.next', 'cache', 'Dockerfile'), 'FROM scratch\n');
      writeFileSync(path.join(dir, '.git', 'Dockerfile'), 'FROM scratch\n');

      expect(discoverDockerfiles(dir)).toEqual([
        'Dockerfile',
        'services/api/Dockerfile',
        'services/job.Dockerfile',
        'worker.Dockerfile',
      ]);
    });
  });

  it('finds worker.Dockerfile in the repository', () => {
    expect(discoverDockerfiles(repoRoot)).toContain('worker.Dockerfile');
  });
});

describe('resolveDockerfilePaths', () => {
  const root = path.resolve(repoRoot);

  it('normalizes relative and in-repository absolute paths to POSIX paths', () => {
    const nested = path.join(root, 'docker', 'app.Dockerfile');
    expect(
      resolveDockerfilePaths(root, ['./worker.Dockerfile', 'docker\\job.Dockerfile', nested]),
    ).toEqual(['worker.Dockerfile', 'docker/job.Dockerfile', 'docker/app.Dockerfile']);
  });

  it('deduplicates equivalent paths while preserving first-seen order', () => {
    const absoluteWorker = path.join(root, 'worker.Dockerfile');
    expect(
      resolveDockerfilePaths(root, [
        'worker.Dockerfile',
        'docker/app.Dockerfile',
        './worker.Dockerfile',
        'sub\\..\\worker.Dockerfile',
        absoluteWorker,
        'docker\\app.Dockerfile',
      ]),
    ).toEqual(['worker.Dockerfile', 'docker/app.Dockerfile']);
  });

  it('rejects empty paths and the repository root itself', () => {
    expect(() => resolveDockerfilePaths(root, [''])).toThrow(/empty/i);
    expect(() => resolveDockerfilePaths(root, ['   '])).toThrow(/empty/i);
    expect(() => resolveDockerfilePaths(root, ['.'])).toThrow(/inside the repository/i);
    expect(() => resolveDockerfilePaths(root, ['.\\'])).toThrow(/inside the repository/i);
  });

  it('rejects paths outside the repository root', () => {
    const outside = path.resolve(root, '..', 'outside.Dockerfile');
    expect(() => resolveDockerfilePaths(root, ['../outside.Dockerfile'])).toThrow(
      /inside the repository/i,
    );
    expect(() => resolveDockerfilePaths(root, ['..\\outside.Dockerfile'])).toThrow(
      /inside the repository/i,
    );
    expect(() => resolveDockerfilePaths(root, ['sub/../../outside.Dockerfile'])).toThrow(
      /inside the repository/i,
    );
    expect(() => resolveDockerfilePaths(root, ['sub\\..\\..\\outside.Dockerfile'])).toThrow(
      /inside the repository/i,
    );
    expect(() => resolveDockerfilePaths(root, ['\\etc\\passwd'])).toThrow(/inside the repository/i);
    expect(() => resolveDockerfilePaths(root, [outside])).toThrow(/inside the repository/i);
  });

  it('rejects option-like paths starting with a hyphen', () => {
    expect(() => resolveDockerfilePaths(root, ['-c'])).toThrow(/start with "-"/i);
    expect(() => resolveDockerfilePaths(root, ['--ignore=DL3008'])).toThrow(/start with "-"/i);
    expect(() => resolveDockerfilePaths(root, ['./-foo.Dockerfile'])).toThrow(/start with "-"/i);
  });
});

describe('buildHadolintArgs', () => {
  it('mounts the repository read-only and separates hadolint options from files', () => {
    expect(
      buildHadolintArgs('/repo', 'ghcr.io/hadolint/hadolint:v2.15.1@sha256:abc', [
        'worker.Dockerfile',
      ]),
    ).toEqual([
      'run',
      '--rm',
      '--volume',
      '/repo:/work:ro',
      '--workdir',
      '/work',
      'ghcr.io/hadolint/hadolint:v2.15.1@sha256:abc',
      'hadolint',
      '--',
      'worker.Dockerfile',
    ]);
  });
});

describe('scripts/lint-dockerfile.ts', () => {
  it('pins HADOLINT_IMAGE in the exact format matched by renovate.json', () => {
    const renovate = JSON.parse(readFileSync(path.join(repoRoot, 'renovate.json'), 'utf8')) as {
      customManagers: Array<{
        managerFilePatterns: string[];
        matchStrings: string[];
        datasourceTemplate?: string;
      }>;
    };
    const dockerManager = renovate.customManagers[0];
    expect(dockerManager?.datasourceTemplate).toBe('docker');

    const fileMatches = dockerManager.managerFilePatterns.some((pattern) =>
      parseRenovateRegex(pattern).test('scripts/lint-dockerfile.ts'),
    );
    expect(fileMatches).toBe(true);

    const script = readFileSync(path.join(repoRoot, 'scripts/lint-dockerfile.ts'), 'utf8');
    const regex = new RegExp(dockerManager.matchStrings[0]);
    const match = regex.exec(script);
    expect(match?.groups).toEqual({
      depName: 'ghcr.io/hadolint/hadolint',
      currentValue: expect.stringMatching(/^v\d+\.\d+\.\d+$/),
      currentDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    });
  });
});

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildDepsStamp,
  clearDepsStamp,
  computeDepsFingerprint,
  E2E_DEPS_STAMP_FILE,
  hasValidDepsCache,
  readDepsStamp,
  writeDepsStamp,
  type DepsCacheMeta,
} from './e2e-cache.ts';
import { withTempDir } from './node-tools.ts';

const baseMeta: DepsCacheMeta = {
  nodeVersion: 'v26.1.0',
  platform: 'linux',
  arch: 'x64',
  pnpmVersion: '12.21.0',
};

function writeFixtureFiles(
  dir: string,
  overrides: Partial<
    Record<'pnpm-lock.yaml' | 'package.json' | 'pnpm-workspace.yaml', string>
  > = {},
) {
  writeFileSync(path.join(dir, 'pnpm-lock.yaml'), overrides['pnpm-lock.yaml'] ?? 'lockfile: 1\n');
  writeFileSync(path.join(dir, 'package.json'), overrides['package.json'] ?? '{"name":"vexto"}\n');
  writeFileSync(
    path.join(dir, 'pnpm-workspace.yaml'),
    overrides['pnpm-workspace.yaml'] ?? 'allowBuilds: {}\n',
  );
}

describe('e2e-cache', () => {
  it('computes a deterministic fingerprint that changes when inputs or runtime metadata change', async () => {
    await withTempDir('vexto-e2e-cache-', async (dir) => {
      writeFixtureFiles(dir);
      const initial = computeDepsFingerprint(dir, baseMeta);
      expect(computeDepsFingerprint(dir, baseMeta)).toBe(initial);

      const differentNode = computeDepsFingerprint(dir, { ...baseMeta, nodeVersion: 'v26.2.0' });
      expect(differentNode).not.toBe(initial);

      const differentArch = computeDepsFingerprint(dir, { ...baseMeta, arch: 'arm64' });
      expect(differentArch).not.toBe(initial);

      writeFixtureFiles(dir, { 'pnpm-lock.yaml': 'lockfile: 2\n' });
      expect(computeDepsFingerprint(dir, baseMeta)).not.toBe(initial);
    });
  });

  it('detects cache hits and misses from the stamp and pnpm modules marker', async () => {
    await withTempDir('vexto-e2e-cache-', async (dir) => {
      writeFixtureFiles(dir);
      const nodeModules = path.join(dir, 'node_modules');
      mkdirSync(nodeModules, { recursive: true });
      const expected = buildDepsStamp(dir, baseMeta);

      expect(readDepsStamp(nodeModules)).toBeNull();
      expect(hasValidDepsCache(nodeModules, expected)).toBe(false);

      // Stamp without .modules.yaml is still a miss.
      writeDepsStamp(nodeModules, expected);
      expect(readDepsStamp(nodeModules)).toEqual(expected);
      expect(hasValidDepsCache(nodeModules, expected)).toBe(false);

      // Adding .modules.yaml makes it a valid cache hit.
      writeFileSync(path.join(nodeModules, '.modules.yaml'), 'hoistPattern: []\n');
      expect(hasValidDepsCache(nodeModules, expected)).toBe(true);

      // Changing any manifest invalidates the cache.
      writeFixtureFiles(dir, { 'package.json': '{"name":"vexto","version":"1.0.0"}\n' });
      const updated = buildDepsStamp(dir, baseMeta);
      expect(hasValidDepsCache(nodeModules, updated)).toBe(false);

      // Corrupt stamp JSON is treated as a miss.
      writeFileSync(path.join(nodeModules, E2E_DEPS_STAMP_FILE), '{not-json');
      expect(readDepsStamp(nodeModules)).toBeNull();
      expect(hasValidDepsCache(nodeModules, expected)).toBe(false);
    });
  });

  it('invalidates a previously valid cache with clearDepsStamp and is a no-op when absent', async () => {
    await withTempDir('vexto-e2e-cache-', async (dir) => {
      writeFixtureFiles(dir);
      const nodeModules = path.join(dir, 'node_modules');
      const expected = buildDepsStamp(dir, baseMeta);

      // Clearing before node_modules or the stamp exists succeeds without throwing.
      expect(() => clearDepsStamp(nodeModules)).not.toThrow();

      mkdirSync(nodeModules, { recursive: true });
      writeFileSync(path.join(nodeModules, '.modules.yaml'), 'hoistPattern: []\n');
      writeDepsStamp(nodeModules, expected);
      expect(hasValidDepsCache(nodeModules, expected)).toBe(true);

      clearDepsStamp(nodeModules);
      expect(readDepsStamp(nodeModules)).toBeNull();
      expect(hasValidDepsCache(nodeModules, expected)).toBe(false);

      // Clearing again when already absent is a no-op.
      expect(() => clearDepsStamp(nodeModules)).not.toThrow();
    });
  });
});

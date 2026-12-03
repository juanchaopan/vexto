import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { PlaywrightTestConfig } from '@playwright/test';
import { describe, expect, it, vi } from 'vitest';
import { repoRoot } from './lib/node-tools.ts';

const ciWorkflow = readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
const deployWorkflow = readFileSync(path.join(repoRoot, '.github/workflows/deploy.yml'), 'utf8');
const deployTargetWorkflow = readFileSync(
  path.join(repoRoot, '.github/workflows/deploy-target.yml'),
  'utf8',
);
const testE2eScript = readFileSync(path.join(repoRoot, 'scripts/test-e2e.ts'), 'utf8');
const packageJson = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
  devDependencies: Record<string, string>;
};
const renovateConfig = JSON.parse(readFileSync(path.join(repoRoot, 'renovate.json'), 'utf8')) as {
  packageRules: Array<{
    groupName?: string;
    matchPackageNames?: string[];
  }>;
};

function jobBlock(workflow: string, jobName: string) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${jobName}:`);
  if (start === -1) {
    throw new Error(`Job "${jobName}" not found in workflow.`);
  }
  const end = lines.findIndex((line, index) => index > start && /^  [a-z0-9-]+:$/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

function readNeedsList(block: string) {
  const lines = block.split(/\r?\n/);
  const inline = lines.find((line) => /^    needs:\s+[a-z0-9-]+$/.test(line));
  if (inline) {
    return [inline.trim().slice('needs:'.length).trim()];
  }
  const start = lines.findIndex((line) => line === '    needs:');
  if (start === -1) {
    throw new Error('Job block has no needs list.');
  }
  const needs: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const match = /^      - ([a-z0-9-]+)$/.exec(line);
    if (match) {
      needs.push(match[1]);
      continue;
    }
    if (line.trim() !== '' && !line.trim().startsWith('#')) {
      break;
    }
  }
  return needs;
}

function readMapping(block: string, key: string) {
  const lines = block.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `    ${key}:`);
  if (start === -1) {
    return undefined;
  }
  const entries: Record<string, string> = {};
  for (const line of lines.slice(start + 1)) {
    const match = /^      ([a-z-]+):\s+([^#]+)/.exec(line);
    if (match) {
      entries[match[1]] = match[2].trim();
      continue;
    }
    if (line.trim() !== '' && !line.trim().startsWith('#')) {
      break;
    }
  }
  return entries;
}

describe('.github/workflows/ci.yml', () => {
  it('runs test-component in the same pinned Playwright image as scripts/test-e2e.ts and package.json', () => {
    const e2eImage = /'(mcr\.microsoft\.com\/playwright:v[^@'\s]+@sha256:[0-9a-f]{64})'/.exec(
      testE2eScript,
    )?.[1];
    expect(e2eImage).toBeDefined();

    const componentJob = jobBlock(ciWorkflow, 'test-component');
    const ciImage = /^\s+image:\s+(\S+)$/m.exec(componentJob)?.[1];
    expect(ciImage).toBe(e2eImage);

    const imageVersion = /:v([^-@]+)-/.exec(ciImage ?? '')?.[1];
    expect(imageVersion).toBe(packageJson.devDependencies['@playwright/test']);

    const playwrightRule = renovateConfig.packageRules.find(
      (rule) => rule.groupName === 'Playwright',
    );
    expect(playwrightRule?.matchPackageNames).toEqual(
      expect.arrayContaining(['@playwright/test', 'playwright', 'mcr.microsoft.com/playwright']),
    );
  });

  it('requires dockerfile-lint before deploy-staging', () => {
    const deployJob = jobBlock(ciWorkflow, 'deploy-staging');
    expect(readNeedsList(deployJob)).toContain('dockerfile-lint');
  });

  it('runs test-e2e without repository secrets and caches container dependencies', () => {
    const e2eJob = jobBlock(ciWorkflow, 'test-e2e');
    expect(e2eJob).not.toContain('secrets.');
    expect(e2eJob).not.toContain('CLERK_SECRET_KEY');
    expect(e2eJob).not.toContain('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY');
    expect(e2eJob).toMatch(/uses:\s+actions\/cache@[0-9a-f]{40}\s+#\s+v\d+\.\d+\.\d+/);
    expect(e2eJob).toContain('E2E_CACHE_DIR:');
  });
});

describe('.github/workflows/deploy-target.yml', () => {
  it('runs smoke tests in a separate smoke job without id-token in the pinned Playwright container', () => {
    const e2eImage = /'(mcr\.microsoft\.com\/playwright:v[^@'\s]+@sha256:[0-9a-f]{64})'/.exec(
      testE2eScript,
    )?.[1];
    expect(e2eImage).toBeDefined();

    const componentImage = /^\s+image:\s+(\S+)$/m.exec(jobBlock(ciWorkflow, 'test-component'))?.[1];
    const smokeJob = jobBlock(deployTargetWorkflow, 'smoke');

    expect(readNeedsList(smokeJob)).toContain('deploy');
    expect(readMapping(smokeJob, 'permissions')).toEqual({ contents: 'read' });
    expect(smokeJob).not.toMatch(/^\s+id-token\s*:/m);

    const smokeImage = /^\s+image:\s+(\S+)$/m.exec(smokeJob)?.[1];
    expect(smokeImage).toBe(e2eImage);
    expect(smokeImage).toBe(componentImage);

    const imageVersion = /:v([^-@]+)-/.exec(smokeImage ?? '')?.[1];
    expect(imageVersion).toBe(packageJson.devDependencies['@playwright/test']);
    expect(smokeJob).toContain('task test-smoke');
  });

  it('keeps smoke tests, browser installation, credential cleanup and concurrency out of deploy', () => {
    const deployJob = jobBlock(deployTargetWorkflow, 'deploy');

    expect(deployJob).not.toContain('task test-smoke');
    expect(deployJob).not.toContain('task browsers');
    expect(deployJob).not.toContain('GOOGLE_GHA_CREDS_PATH');
    expect(deployJob).not.toContain('ACTIONS_ID_TOKEN_REQUEST_TOKEN');
    expect(readMapping(deployJob, 'concurrency')).toBeUndefined();
  });

  it('serializes deploy and smoke together via concurrency on the caller jobs', () => {
    const ciDeployJob = jobBlock(ciWorkflow, 'deploy-staging');
    expect(readMapping(ciDeployJob, 'concurrency')).toEqual({
      group: 'deploy-staging',
      'cancel-in-progress': 'false',
    });

    const manualDeployJob = jobBlock(deployWorkflow, 'deploy');
    expect(readMapping(manualDeployJob, 'concurrency')).toEqual({
      group: 'deploy-${{ inputs.target }}',
      'cancel-in-progress': 'false',
    });
  });
});

type PlaywrightFilePattern = string | RegExp | Array<string | RegExp>;

function matchesPlaywrightPattern(
  candidates: string[],
  pattern: PlaywrightFilePattern | undefined,
  defaultMatch: boolean,
) {
  if (pattern === undefined) {
    return defaultMatch;
  }
  const patterns = Array.isArray(pattern) ? pattern : [pattern];
  return patterns.some((entry) =>
    candidates.some((candidate) =>
      entry instanceof RegExp ? entry.test(candidate) : path.posix.matchesGlob(candidate, entry),
    ),
  );
}

function projectRunsSpec(
  config: PlaywrightTestConfig,
  project: NonNullable<PlaywrightTestConfig['projects']>[number],
  specPath: string,
) {
  const relativePath = config.testDir ? path.posix.relative(config.testDir, specPath) : specPath;
  const candidates = relativePath === specPath ? [specPath] : [specPath, relativePath];
  const testMatch = project.testMatch ?? config.testMatch;
  const testIgnore = project.testIgnore ?? config.testIgnore;
  return (
    matchesPlaywrightPattern(candidates, testMatch, true) &&
    !matchesPlaywrightPattern(candidates, testIgnore, false)
  );
}

describe('playwright.config.ts', () => {
  it('runs e2e/tts.spec.ts in only one browser project while browser specs run in all projects', async () => {
    const previousBaseUrl = process.env.E2E_BASE_URL;
    process.env.E2E_BASE_URL = 'https://example.com';
    let config: PlaywrightTestConfig;
    try {
      vi.resetModules();
      ({ default: config } = await import('../playwright.config.ts'));
    } finally {
      if (previousBaseUrl === undefined) {
        delete process.env.E2E_BASE_URL;
      } else {
        process.env.E2E_BASE_URL = previousBaseUrl;
      }
    }

    const projects = config.projects ?? [];
    expect(projects.length).toBeGreaterThan(1);

    const ttsProjects = projects.filter((project) =>
      projectRunsSpec(config, project, 'e2e/tts.spec.ts'),
    );
    expect(ttsProjects).toHaveLength(1);

    const signInProjects = projects.filter((project) =>
      projectRunsSpec(config, project, 'e2e/sign-in.spec.ts'),
    );
    expect(signInProjects).toHaveLength(projects.length);
  });
});

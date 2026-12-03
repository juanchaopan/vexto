import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from './lib/node-tools.ts';

const ciWorkflow = readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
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

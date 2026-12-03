import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readManifest, repoRoot } from './lib/node-tools.ts';

const lefthookConfig = readFileSync(path.join(repoRoot, 'lefthook.yml'), 'utf8');

const commitCheckFiles = [
  'lefthook.yml',
  'commitlint.config.mjs',
  'scripts/check-commits.ts',
  'scripts/lib/branches.ts',
  'scripts/lib/commit-rules.ts',
  'scripts/lib/git.ts',
  'scripts/lib/node-tools.ts',
  'scripts/lib/path-patterns.ts',
] as const;

const WORKTREE_CASE_TIMEOUT = 20_000;

function topLevelSection(yaml: string, sectionName: string) {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `${sectionName}:`);
  if (start === -1) {
    throw new Error(`Section "${sectionName}" not found in lefthook.yml.`);
  }
  const end = lines.findIndex((line, index) => index > start && /^[a-z0-9_-]+:/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

function lefthookEntryPath() {
  const { bin } = readManifest('lefthook');
  const entry = typeof bin === 'string' ? bin : bin?.lefthook;
  if (!entry) {
    throw new Error('lefthook package has no "lefthook" command.');
  }
  return path.join(repoRoot, 'node_modules', 'lefthook', entry);
}

function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_') || key.startsWith('LEFTHOOK')) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

function runGit(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = cleanEnv()) {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

describe('lefthook.yml', () => {
  it('single-quotes {1} in every commit-msg command', () => {
    const commitMsgSection = topLevelSection(lefthookConfig, 'commit-msg');
    const commands = [...commitMsgSection.matchAll(/^\s+run:\s+(.+)$/gm)].map((match) =>
      match[1].trim(),
    );

    expect(commands).toEqual([
      "pnpm exec commitlint --edit '{1}'",
      "node scripts/check-commits.ts --message-file '{1}'",
    ]);
    for (const command of commands) {
      expect(command).toContain("'{1}'");
      expect(command.replaceAll("'{1}'", '')).not.toContain('{1}');
    }
  });

  it('uses non-overlapping doublestar globs for the dockerfile pre-commit job', () => {
    const preCommitSection = topLevelSection(lefthookConfig, 'pre-commit');
    const dockerfileBlock = /-\s+name:\s+dockerfile[\s\S]*?(?=\n\s+-\s+name:|$)/.exec(
      preCommitSection,
    )?.[0];
    expect(dockerfileBlock).toBeDefined();

    const globs = [...(dockerfileBlock ?? '').matchAll(/^\s+-\s+'([^']+)'$/gm)].map(
      (match) => match[1],
    );
    expect(globs).toEqual(['**/Dockerfile', '**/*.Dockerfile']);
  });

  it(
    'runs commit-msg hooks when committing in a git worktree under a directory with spaces',
    async () => {
      const tempRoot = await mkdtemp(path.join(tmpdir(), 'vexto lefthook worktree '));
      const mainRepo = path.join(tempRoot, 'main repo');
      const worktree = path.join(tempRoot, 'linked worktree');
      const worktreeNodeModules = path.join(worktree, 'node_modules');

      try {
        mkdirSync(mainRepo, { recursive: true });
        runGit(mainRepo, ['init', '--quiet', '--initial-branch', 'main']);
        runGit(mainRepo, ['config', 'user.name', 'Test']);
        runGit(mainRepo, ['config', 'user.email', 'test@example.com']);
        runGit(mainRepo, ['config', 'commit.gpgsign', 'false']);
        runGit(mainRepo, ['config', 'core.autocrlf', 'false']);

        for (const relativeFile of commitCheckFiles) {
          const target = path.join(mainRepo, relativeFile);
          mkdirSync(path.dirname(target), { recursive: true });
          copyFileSync(path.join(repoRoot, relativeFile), target);
        }
        writeFileSync(
          path.join(mainRepo, 'package.json'),
          JSON.stringify({ name: 'worktree-hook-test', private: true, type: 'module' }, null, 2),
        );
        writeFileSync(path.join(mainRepo, '.gitignore'), 'node_modules/\n');

        runGit(mainRepo, ['add', '--all']);
        runGit(mainRepo, [
          'commit',
          '--quiet',
          '--no-verify',
          '--message',
          'chore: initial commit',
        ]);
        runGit(mainRepo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);

        runGit(mainRepo, [
          'worktree',
          'add',
          '--quiet',
          '-b',
          'maintenance/6-worktree-hook',
          worktree,
          'main',
        ]);

        symlinkSync(
          path.join(repoRoot, 'node_modules'),
          worktreeNodeModules,
          process.platform === 'win32' ? 'junction' : 'dir',
        );

        const hookEnv = cleanEnv({ LEFTHOOK: '1' });

        const installResult = spawnSync(
          process.execPath,
          [lefthookEntryPath(), 'install', 'commit-msg'],
          {
            cwd: worktree,
            env: hookEnv,
            encoding: 'utf8',
          },
        );
        expect(
          installResult.status,
          `lefthook install failed:\n${installResult.stdout}\n${installResult.stderr}`,
        ).toBe(0);

        writeFileSync(path.join(worktree, 'note.txt'), 'ok\n');
        runGit(worktree, ['add', 'note.txt']);

        const commitResult = spawnSync(
          'git',
          [
            'commit',
            '--message',
            'chore(hooks): verify spaced worktree path (#6)\n\nStep: implement',
          ],
          {
            cwd: worktree,
            env: hookEnv,
            encoding: 'utf8',
          },
        );

        const combinedOutput = `${commitResult.stdout}\n${commitResult.stderr}`;
        expect(commitResult.status, `git commit failed:\n${combinedOutput}`).toBe(0);
        expect(combinedOutput).not.toMatch(/Can't find lefthook/i);
        expect(combinedOutput).toContain('commitlint');
        expect(combinedOutput).toContain('workflow rules');
        expect(runGit(worktree, ['log', '-1', '--format=%s']).trim()).toBe(
          'chore(hooks): verify spaced worktree path (#6)',
        );
      } finally {
        // Remove the node_modules link first so temp directory cleanup only unlinks the pointer.
        rmSync(worktreeNodeModules, { recursive: true, force: true });
        await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
    WORKTREE_CASE_TIMEOUT,
  );
});

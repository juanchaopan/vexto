import { describe, expect, it } from 'vitest';
import {
  deleteDockerImageArgs,
  listDockerImagesArgs,
  parseDockerImages,
} from './artifact-registry.ts';
import { artifactRepositoryPath } from './google-cloud.ts';

const target = { projectId: 'vexto-staging', region: 'us-central1' };
const repositoryPath = artifactRepositoryPath(target);
const digestA = `sha256:${'a'.repeat(64)}`;
const digestB = `sha256:${'b'.repeat(64)}`;

describe('parseDockerImages', () => {
  it('returns an empty list for empty, whitespace-only, or [] output', () => {
    expect(parseDockerImages('', repositoryPath)).toEqual([]);
    expect(parseDockerImages('   \n\t  ', repositoryPath)).toEqual([]);
    expect(parseDockerImages('[]', repositoryPath)).toEqual([]);
  });

  it('extracts image digests and ignores extra fields returned by gcloud', () => {
    const output = JSON.stringify([
      {
        package: `${repositoryPath}/worker`,
        version: digestA,
        tags: ['7a176e0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f'],
        createTime: '2026-12-09T00:00:00Z',
      },
    ]);

    expect(parseDockerImages(output, repositoryPath)).toEqual([
      `${repositoryPath}/worker@${digestA}`,
    ]);
  });

  it('deduplicates repeated digests across tags while preserving order', () => {
    const output = JSON.stringify([
      { package: `${repositoryPath}/worker`, version: digestB, tags: ['latest'] },
      { package: `${repositoryPath}/worker`, version: digestA, tags: ['commit-1'] },
      { package: `${repositoryPath}/worker`, version: digestB, tags: ['commit-2'] },
      { package: `${repositoryPath}/helper`, version: digestA, tags: [] },
    ]);

    expect(parseDockerImages(output, repositoryPath)).toEqual([
      `${repositoryPath}/worker@${digestB}`,
      `${repositoryPath}/worker@${digestA}`,
      `${repositoryPath}/helper@${digestA}`,
    ]);
  });

  it('throws on malformed JSON', () => {
    expect(() => parseDockerImages('{not-json', repositoryPath)).toThrow('not valid JSON');
  });

  it('throws when the JSON does not match the expected schema', () => {
    expect(() => parseDockerImages('{}', repositoryPath)).toThrow('unexpected shape');
    expect(() => parseDockerImages(JSON.stringify([{ package: 'only' }]), repositoryPath)).toThrow(
      'unexpected shape',
    );
  });

  it('rejects packages outside the repository or with unsafe characters', () => {
    const otherRepo = 'us-central1-docker.pkg.dev/other-project/vexto/worker';
    expect(() =>
      parseDockerImages(JSON.stringify([{ package: otherRepo, version: digestA }]), repositoryPath),
    ).toThrow('invalid or outside');

    expect(() =>
      parseDockerImages(
        JSON.stringify([{ package: `${repositoryPath}-extra/worker`, version: digestA }]),
        repositoryPath,
      ),
    ).toThrow('invalid or outside');

    expect(() =>
      parseDockerImages(
        JSON.stringify([{ package: `${repositoryPath}/`, version: digestA }]),
        repositoryPath,
      ),
    ).toThrow('invalid or outside');

    expect(() =>
      parseDockerImages(
        JSON.stringify([{ package: `${repositoryPath}/worker;rm -rf /`, version: digestA }]),
        repositoryPath,
      ),
    ).toThrow('invalid or outside');

    expect(() =>
      parseDockerImages(
        JSON.stringify([{ package: `${repositoryPath}/../other/worker`, version: digestA }]),
        repositoryPath,
      ),
    ).toThrow('invalid or outside');
  });

  it('rejects invalid image digests', () => {
    expect(() =>
      parseDockerImages(
        JSON.stringify([{ package: `${repositoryPath}/worker`, version: 'latest' }]),
        repositoryPath,
      ),
    ).toThrow('digest is invalid');

    expect(() =>
      parseDockerImages(
        JSON.stringify([
          { package: `${repositoryPath}/worker`, version: `sha256:${'A'.repeat(64)}` },
        ]),
        repositoryPath,
      ),
    ).toThrow('digest is invalid');

    expect(() =>
      parseDockerImages(
        JSON.stringify([
          { package: `${repositoryPath}/worker`, version: `sha256:${'a'.repeat(63)}` },
        ]),
        repositoryPath,
      ),
    ).toThrow('digest is invalid');
  });
});

describe('gcloud arguments', () => {
  it('lists images in the target repository as JSON including tags', () => {
    expect(listDockerImagesArgs(target)).toEqual([
      'artifacts',
      'docker',
      'images',
      'list',
      'us-central1-docker.pkg.dev/vexto-staging/vexto',
      '--include-tags',
      '--format=json',
    ]);
  });

  it('deletes one image digest along with its tags quietly', () => {
    const imageDigest = `${repositoryPath}/worker@${digestA}`;
    expect(deleteDockerImageArgs(imageDigest)).toEqual([
      'artifacts',
      'docker',
      'images',
      'delete',
      imageDigest,
      '--delete-tags',
      '--quiet',
    ]);
  });
});

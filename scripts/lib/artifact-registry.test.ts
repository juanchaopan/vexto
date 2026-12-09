import { describe, expect, it, vi } from 'vitest';
import {
  cleanupDockerImages,
  deleteDockerImageArgs,
  listDockerImagesArgs,
  parseDockerImages,
  type GcloudRunner,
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

    expect(() =>
      parseDockerImages(
        JSON.stringify([{ package: `${repositoryPath}/.`, version: digestA }]),
        repositoryPath,
      ),
    ).toThrow('invalid or outside');

    expect(() =>
      parseDockerImages(
        JSON.stringify([{ package: `${repositoryPath}//worker`, version: digestA }]),
        repositoryPath,
      ),
    ).toThrow('invalid or outside');

    expect(() =>
      parseDockerImages(
        JSON.stringify([{ package: `${repositoryPath}/worker/`, version: digestA }]),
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

describe('cleanupDockerImages', () => {
  const imageA = `${repositoryPath}/worker@${digestA}`;
  const imageB = `${repositoryPath}/worker@${digestB}`;
  const twoImagesJson = JSON.stringify([
    { package: `${repositoryPath}/worker`, version: digestA },
    { package: `${repositoryPath}/worker`, version: digestB },
  ]);

  it('returns { listed: 0, deleted: 0 } without calling delete when the repository is empty', async () => {
    const runGcloud = vi.fn<GcloudRunner>().mockResolvedValueOnce({ code: 0, output: '[]' });

    await expect(cleanupDockerImages(target, runGcloud)).resolves.toEqual({
      listed: 0,
      deleted: 0,
    });
    expect(runGcloud).toHaveBeenCalledTimes(1);
    expect(runGcloud).toHaveBeenCalledWith(listDockerImagesArgs(target), { captureOutput: true });
  });

  it('deletes all listed images without re-listing when every delete succeeds', async () => {
    const runGcloud = vi
      .fn<GcloudRunner>()
      .mockResolvedValueOnce({ code: 0, output: twoImagesJson })
      .mockResolvedValueOnce({ code: 0, output: '' })
      .mockResolvedValueOnce({ code: 0, output: '' });

    await expect(cleanupDockerImages(target, runGcloud)).resolves.toEqual({
      listed: 2,
      deleted: 2,
    });
    expect(runGcloud).toHaveBeenCalledTimes(3);
    expect(runGcloud).toHaveBeenNthCalledWith(2, deleteDockerImageArgs(imageA));
    expect(runGcloud).toHaveBeenNthCalledWith(3, deleteDockerImageArgs(imageB));
  });

  it('attempts every delete and succeeds idempotently when a failed delete is gone on re-list', async () => {
    const runGcloud = vi
      .fn<GcloudRunner>()
      .mockResolvedValueOnce({ code: 0, output: twoImagesJson })
      .mockResolvedValueOnce({ code: 1, output: '' })
      .mockResolvedValueOnce({ code: 0, output: '' })
      .mockResolvedValueOnce({ code: 0, output: '[]' });

    await expect(cleanupDockerImages(target, runGcloud)).resolves.toEqual({
      listed: 2,
      deleted: 1,
    });
    expect(runGcloud).toHaveBeenCalledTimes(4);
    expect(runGcloud).toHaveBeenNthCalledWith(2, deleteDockerImageArgs(imageA));
    expect(runGcloud).toHaveBeenNthCalledWith(3, deleteDockerImageArgs(imageB));
    expect(runGcloud).toHaveBeenNthCalledWith(4, listDockerImagesArgs(target), {
      captureOutput: true,
    });
  });

  it('attempts every delete and throws naming remaining digests when re-list is non-empty', async () => {
    const runGcloud = vi
      .fn<GcloudRunner>()
      .mockResolvedValueOnce({ code: 0, output: twoImagesJson })
      .mockResolvedValueOnce({ code: 1, output: '' })
      .mockResolvedValueOnce({ code: 0, output: '' })
      .mockResolvedValueOnce({
        code: 0,
        output: JSON.stringify([{ package: `${repositoryPath}/worker`, version: digestA }]),
      });

    await expect(cleanupDockerImages(target, runGcloud)).rejects.toThrow(
      `deleted 1 image(s) with 1 failure(s) [${imageA} (exit 1)]; remaining image(s): ${imageA}`,
    );
    expect(runGcloud).toHaveBeenCalledTimes(4);
    expect(runGcloud).toHaveBeenNthCalledWith(2, deleteDockerImageArgs(imageA));
    expect(runGcloud).toHaveBeenNthCalledWith(3, deleteDockerImageArgs(imageB));
  });

  it('throws when the initial list command fails', async () => {
    const runGcloud = vi.fn<GcloudRunner>().mockResolvedValueOnce({ code: 1, output: '' });

    await expect(cleanupDockerImages(target, runGcloud)).rejects.toThrow(
      `Listing Artifact Registry images in ${repositoryPath} failed (gcloud exited with 1).`,
    );
    expect(runGcloud).toHaveBeenCalledTimes(1);
  });

  it('throws when the re-list command fails after a delete failure', async () => {
    const runGcloud = vi
      .fn<GcloudRunner>()
      .mockResolvedValueOnce({ code: 0, output: twoImagesJson })
      .mockResolvedValueOnce({ code: 1, output: '' })
      .mockResolvedValueOnce({ code: 0, output: '' })
      .mockResolvedValueOnce({ code: 2, output: '' });

    await expect(cleanupDockerImages(target, runGcloud)).rejects.toThrow(
      `Re-listing Artifact Registry images in ${repositoryPath} failed (gcloud exited with 2).`,
    );
    expect(runGcloud).toHaveBeenCalledTimes(4);
  });
});

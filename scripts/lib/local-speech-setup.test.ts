// Unit tests for shared local speech verification, engine loading, and Neon S3 client fetching.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedMp3Encoder, SpeechEngine } from '../../src/features/speech/index.ts';
import type { ObjectStorage } from '../../src/lib/storage/object-storage.ts';
import type { NeonTarget } from './neon-targets.ts';
import type { SpeechModel } from './speech-model.ts';

const {
  resolveLocalMp3EncoderMock,
  loadSpeechEngineMock,
  createObjectStorageMock,
  pnpmSecretOutputMock,
  readSpeechModelMock,
  localModelDirMock,
  matchesChecksumMock,
} = vi.hoisted(() => ({
  resolveLocalMp3EncoderMock: vi.fn(),
  loadSpeechEngineMock: vi.fn(),
  createObjectStorageMock: vi.fn(),
  pnpmSecretOutputMock: vi.fn(),
  readSpeechModelMock: vi.fn(),
  localModelDirMock: vi.fn(),
  matchesChecksumMock: vi.fn(),
}));

vi.mock('../../src/features/speech/index.ts', () => ({
  resolveLocalMp3Encoder: resolveLocalMp3EncoderMock,
  loadSpeechEngine: loadSpeechEngineMock,
}));

vi.mock('../../src/lib/storage/object-storage.ts', () => ({
  createObjectStorage: createObjectStorageMock,
}));

vi.mock('./node-tools.ts', () => ({
  pnpmSecretOutput: pnpmSecretOutputMock,
  repoRoot: '/repo',
}));

vi.mock('./speech-model.ts', () => ({
  readSpeechModel: readSpeechModelMock,
  localModelDir: localModelDirMock,
  matchesChecksum: matchesChecksumMock,
}));

import {
  fetchNeonStorageClient,
  loadVerifiedSpeechEngine,
  modelFileError,
  prepareLocalSpeechRuntime,
  verifyLocalSpeechSetup,
} from './local-speech-setup.ts';

class TestSetupError extends Error {}
const makeError = (message: string) => new TestSetupError(message);

const sampleModel: SpeechModel = {
  name: 'supertonic-3',
  repository: 'Supertone/supertonic-3',
  revision: 'a'.repeat(40),
  files: [
    { path: 'onnx/vocoder.onnx', size: 128, sha256: 'b'.repeat(64) },
    { path: 'voice_styles/F1.json', size: 64, sha256: 'c'.repeat(64) },
  ],
};

const sampleEncoder: ResolvedMp3Encoder = {
  encoder: vi.fn(async () => new Uint8Array()),
  description: 'lame (test)',
};

const sampleTarget: NeonTarget = {
  projectId: 'proj-1',
  branchId: 'br-1',
  database: 'neondb',
  storage: {
    bucket: 'vexto-staging-audio',
    endpoint: 'https://storage.example.test',
    region: 'us-east-2',
    credentialName: 'vexto-staging',
  },
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('modelFileError', () => {
  it('maps ENOENT, EACCES, EPERM and unknown errors to safe messages via createError', () => {
    const enoent = modelFileError(
      'onnx/vocoder.onnx',
      Object.assign(new Error('ENOENT: /secret/host/path'), { code: 'ENOENT' }),
      makeError,
    );
    expect(enoent).toBeInstanceOf(TestSetupError);
    expect(enoent.message).toBe(
      'Missing onnx/vocoder.onnx in .models/; run `task model-download`.',
    );
    expect(enoent.message).not.toContain('/secret/host/path');

    const eacces = modelFileError(
      'onnx/vocoder.onnx',
      Object.assign(new Error('EACCES: /secret/host/path'), { code: 'EACCES' }),
      makeError,
    );
    expect(eacces).toBeInstanceOf(TestSetupError);
    expect(eacces.message).toContain('permission denied');
    expect(eacces.message).not.toContain('/secret/host/path');

    const eperm = modelFileError(
      'voice_styles/F1.json',
      Object.assign(new Error('EPERM: /secret/host/path'), { code: 'EPERM' }),
      makeError,
    );
    expect(eperm).toBeInstanceOf(TestSetupError);
    expect(eperm.message).toContain('permission denied');

    const unknown = modelFileError(
      'speech model supertonic-3',
      new Error('unexpected /secret/host/detail'),
      makeError,
    );
    expect(unknown).toBeInstanceOf(TestSetupError);
    expect(unknown.message).toContain('Could not read speech model supertonic-3 from .models/');
    expect(unknown.message).not.toContain('/secret/host/detail');

    const nonObject = modelFileError('onnx/vocoder.onnx', 'raw-string-error', makeError);
    expect(nonObject).toBeInstanceOf(TestSetupError);
    expect(nonObject.message).toContain('Could not read onnx/vocoder.onnx from .models/');
  });
});

describe('verifyLocalSpeechSetup and loadVerifiedSpeechEngine', () => {
  it('returns the verified model, directory, and encoder when all checksums match', async () => {
    resolveLocalMp3EncoderMock.mockReturnValue(sampleEncoder);
    readSpeechModelMock.mockReturnValue(sampleModel);
    localModelDirMock.mockReturnValue('/repo/.models/supertonic-3/' + sampleModel.revision);
    matchesChecksumMock.mockResolvedValue(true);

    const setup = await verifyLocalSpeechSetup({ lameBin: '/usr/bin/lame' }, makeError);

    expect(setup).toEqual({
      model: sampleModel,
      modelDir: '/repo/.models/supertonic-3/' + sampleModel.revision,
      encoder: sampleEncoder,
    });
    expect(resolveLocalMp3EncoderMock).toHaveBeenCalledWith(expect.any(Object), {
      lameBin: '/usr/bin/lame',
    });
    expect(matchesChecksumMock).toHaveBeenCalledTimes(2);
  });

  it('wraps encoder resolution, checksum read errors, and checksum mismatches via createError', async () => {
    resolveLocalMp3EncoderMock.mockImplementation(() => {
      throw new Error('No lame binary found.');
    });
    await expect(verifyLocalSpeechSetup({}, makeError)).rejects.toThrow(TestSetupError);
    await expect(verifyLocalSpeechSetup({}, makeError)).rejects.toThrow('No lame binary found.');

    resolveLocalMp3EncoderMock.mockReturnValue(sampleEncoder);
    readSpeechModelMock.mockReturnValue(sampleModel);
    localModelDirMock.mockReturnValue('/repo/.models/supertonic-3/' + sampleModel.revision);
    matchesChecksumMock.mockRejectedValueOnce(
      Object.assign(new Error('EACCES /private/path'), { code: 'EACCES' }),
    );
    await expect(verifyLocalSpeechSetup({}, makeError)).rejects.toThrow(
      'Cannot read onnx/vocoder.onnx in .models/ (permission denied); check .models/ file permissions.',
    );

    matchesChecksumMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(verifyLocalSpeechSetup({}, makeError)).rejects.toThrow(
      'voice_styles/F1.json is missing or does not match config/speech-model.json; run `task model-download`.',
    );
  });

  it('wraps readSpeechModel failures via createError without leaking raw host paths', async () => {
    resolveLocalMp3EncoderMock.mockReturnValue(sampleEncoder);

    readSpeechModelMock.mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOENT: /secret/host/config/speech-model.json'), {
        code: 'ENOENT',
      });
    });
    const enoent = await verifyLocalSpeechSetup({}, makeError).catch((error: unknown) => error);
    expect(enoent).toBeInstanceOf(TestSetupError);
    expect((enoent as Error).message).toBe('config/speech-model.json does not exist.');
    expect((enoent as Error).message).not.toContain('/secret/host');

    readSpeechModelMock.mockImplementationOnce(() => {
      throw Object.assign(new Error('EACCES: /secret/host/config/speech-model.json'), {
        code: 'EACCES',
      });
    });
    const eacces = await verifyLocalSpeechSetup({}, makeError).catch((error: unknown) => error);
    expect(eacces).toBeInstanceOf(TestSetupError);
    expect((eacces as Error).message).toContain('config/speech-model.json (permission denied)');
    expect((eacces as Error).message).not.toContain('/secret/host');

    readSpeechModelMock.mockImplementationOnce(() => {
      throw Object.assign(new Error('EPERM: /secret/host/config/speech-model.json'), {
        code: 'EPERM',
      });
    });
    const eperm = await verifyLocalSpeechSetup({}, makeError).catch((error: unknown) => error);
    expect(eperm).toBeInstanceOf(TestSetupError);
    expect((eperm as Error).message).toContain('config/speech-model.json (permission denied)');

    readSpeechModelMock.mockImplementationOnce(() => {
      throw new SyntaxError('Unexpected token } in JSON at position 10');
    });
    const badJson = await verifyLocalSpeechSetup({}, makeError).catch((error: unknown) => error);
    expect(badJson).toBeInstanceOf(TestSetupError);
    expect((badJson as Error).message).toBe('config/speech-model.json is not valid JSON.');

    readSpeechModelMock.mockImplementationOnce(() => {
      throw new Error('config/speech-model.json is invalid: revision must be a full commit SHA.');
    });
    const invalidSchema = await verifyLocalSpeechSetup({}, makeError).catch(
      (error: unknown) => error,
    );
    expect(invalidSchema).toBeInstanceOf(TestSetupError);
    expect((invalidSchema as Error).message).toBe(
      'config/speech-model.json is invalid: revision must be a full commit SHA.',
    );

    readSpeechModelMock.mockImplementationOnce(() => {
      throw new Error('unexpected /secret/host/failure');
    });
    const unknown = await verifyLocalSpeechSetup({}, makeError).catch((error: unknown) => error);
    expect(unknown).toBeInstanceOf(TestSetupError);
    expect((unknown as Error).message).toBe('Could not read or parse config/speech-model.json.');
    expect((unknown as Error).message).not.toContain('/secret/host');
  });

  it('loads the speech engine and wraps load failures safely via modelFileError', async () => {
    const fakeEngine = { synthesize: vi.fn() } as unknown as SpeechEngine;
    loadSpeechEngineMock.mockResolvedValueOnce(fakeEngine);
    const setup = {
      model: sampleModel,
      modelDir: '/repo/.models/supertonic-3/' + sampleModel.revision,
      encoder: sampleEncoder,
    };

    await expect(loadVerifiedSpeechEngine(setup, makeError)).resolves.toBe(fakeEngine);

    loadSpeechEngineMock.mockRejectedValueOnce(
      Object.assign(new Error('ENOENT /private/model'), { code: 'ENOENT' }),
    );
    await expect(loadVerifiedSpeechEngine(setup, makeError)).rejects.toThrow(
      'Missing speech model supertonic-3 in .models/; run `task model-download`.',
    );
  });
});

describe('fetchNeonStorageClient', () => {
  const tokenSecret = 'tok_staging_DO_NOT_LEAK_11';
  const s3Secret = 'neon_s3_secret_DO_NOT_LEAK_99';

  it('fetches credentials in memory and constructs ObjectStorage', async () => {
    const fakeStorage: ObjectStorage = { putObject: vi.fn(), deleteObject: vi.fn() };
    createObjectStorageMock.mockReturnValue(fakeStorage);
    pnpmSecretOutputMock
      .mockResolvedValueOnce(
        JSON.stringify([
          { token_id: tokenSecret, name: 'vexto-staging', scopes: ['storage:write'] },
        ]),
      )
      .mockResolvedValueOnce(
        JSON.stringify({ token_id: tokenSecret, s3_secret_access_key: s3Secret }),
      );

    const storage = await fetchNeonStorageClient('2.21.0', sampleTarget, 'staging', makeError);

    expect(storage).toBe(fakeStorage);
    expect(createObjectStorageMock).toHaveBeenCalledWith({
      endpoint: 'https://storage.example.test',
      region: 'us-east-2',
      bucket: 'vexto-staging-audio',
      accessKeyId: tokenSecret,
      secretAccessKey: s3Secret,
    });
  });

  it('wraps missing storage config and invalid NEON_CLI_VERSION via createError', async () => {
    await expect(
      fetchNeonStorageClient(
        '2.21.0',
        { projectId: 'proj-1', branchId: 'br-1' },
        'staging',
        makeError,
      ),
    ).rejects.toThrow(TestSetupError);

    await expect(
      fetchNeonStorageClient('not-a-semver', sampleTarget, 'staging', makeError),
    ).rejects.toThrow(TestSetupError);
  });

  it('never leaks secrets when list, parse, or reveal fails', async () => {
    pnpmSecretOutputMock.mockRejectedValueOnce(new Error(`neonctl failed ${s3Secret}`));
    const listError = await fetchNeonStorageClient(
      '2.21.0',
      sampleTarget,
      'staging',
      makeError,
    ).catch((error: unknown) => error);
    expect(listError).toBeInstanceOf(TestSetupError);
    expect((listError as Error).message).toContain(
      'could not list storage credentials for staging',
    );
    expect((listError as Error).message).not.toContain(s3Secret);

    pnpmSecretOutputMock.mockResolvedValueOnce(`corrupt stdout ${tokenSecret}`);
    const parseError = await fetchNeonStorageClient(
      '2.21.0',
      sampleTarget,
      'staging',
      makeError,
    ).catch((error: unknown) => error);
    expect(parseError).toBeInstanceOf(TestSetupError);
    expect((parseError as Error).message).toContain('valid storage credentials list');
    expect((parseError as Error).message).not.toContain(tokenSecret);

    pnpmSecretOutputMock
      .mockResolvedValueOnce(
        JSON.stringify([
          { token_id: tokenSecret, name: 'vexto-staging', scopes: ['storage:write'] },
        ]),
      )
      .mockRejectedValueOnce(new Error(`reveal failed with ${s3Secret} and ${tokenSecret}`));
    const revealError = await fetchNeonStorageClient(
      '2.21.0',
      sampleTarget,
      'staging',
      makeError,
    ).catch((error: unknown) => error);
    expect(revealError).toBeInstanceOf(TestSetupError);
    expect((revealError as Error).message).toContain(
      'could not reveal storage credentials for staging',
    );
    expect((revealError as Error).message).not.toContain(tokenSecret);
    expect((revealError as Error).message).not.toContain(s3Secret);
  });
});

describe('prepareLocalSpeechRuntime', () => {
  const dbUrl = 'postgresql://user:secret-pass@db.example.test/neondb';
  const tokenSecret = 'tok_staging_runtime_11';
  const s3Secret = 'neon_s3_runtime_secret_99';

  it('fetches only the database URL in dry-run mode and guards storage and synthesizer', async () => {
    pnpmSecretOutputMock.mockResolvedValueOnce(`${dbUrl}\n`);
    const logs: string[] = [];
    const createSynthesizer = vi.fn();

    const runtime = await prepareLocalSpeechRuntime({
      target: sampleTarget,
      targetName: 'staging',
      neonCliVersion: '2.21.0',
      dryRun: true,
      createError: makeError,
      createSynthesizer,
      log: (line) => logs.push(line),
    });

    expect(runtime.connectionString).toBe(dbUrl);
    expect(logs).toEqual(['Resolved target staging via Neon CLI (database, dry-run).']);
    expect(resolveLocalMp3EncoderMock).not.toHaveBeenCalled();
    expect(createObjectStorageMock).not.toHaveBeenCalled();
    expect(createSynthesizer).not.toHaveBeenCalled();

    await expect(
      runtime.storage.putObject('speech/a.mp3', new Uint8Array(), 'audio/mpeg'),
    ).rejects.toThrow(TestSetupError);
    await expect(
      runtime.storage.putObject('speech/a.mp3', new Uint8Array(), 'audio/mpeg'),
    ).rejects.toThrow('Storage must not be called in --dry-run mode.');
    await expect(runtime.storage.deleteObject('speech/a.mp3')).rejects.toThrow(
      'Storage must not be called in --dry-run mode.',
    );
    await expect(runtime.loadSynthesizer()).rejects.toThrow(TestSetupError);
    await expect(runtime.loadSynthesizer()).rejects.toThrow(
      'Synthesizer must not be called in --dry-run mode.',
    );
  });

  it('verifies local speech setup, fetches database and storage, and lazily loads the synthesizer', async () => {
    const fakeStorage: ObjectStorage = { putObject: vi.fn(), deleteObject: vi.fn() };
    const fakeEngine = { sampleRate: 24_000, synthesize: vi.fn() } as unknown as SpeechEngine;
    const fakeSynthesizer = { synthesize: vi.fn() };
    const modelDir = `/repo/.models/supertonic-3/${sampleModel.revision}`;

    resolveLocalMp3EncoderMock.mockReturnValue(sampleEncoder);
    readSpeechModelMock.mockReturnValue(sampleModel);
    localModelDirMock.mockReturnValue(modelDir);
    matchesChecksumMock.mockResolvedValue(true);
    createObjectStorageMock.mockReturnValue(fakeStorage);
    loadSpeechEngineMock.mockResolvedValue(fakeEngine);
    pnpmSecretOutputMock
      .mockResolvedValueOnce(`${dbUrl}\n`)
      .mockResolvedValueOnce(
        JSON.stringify([
          { token_id: tokenSecret, name: 'vexto-staging', scopes: ['storage:write'] },
        ]),
      )
      .mockResolvedValueOnce(
        JSON.stringify({ token_id: tokenSecret, s3_secret_access_key: s3Secret }),
      );

    const logs: string[] = [];
    const createSynthesizer = vi.fn(() => fakeSynthesizer);

    const runtime = await prepareLocalSpeechRuntime({
      target: sampleTarget,
      targetName: 'staging',
      neonCliVersion: '2.21.0',
      dryRun: false,
      lameBin: '/usr/bin/lame',
      createError: makeError,
      createSynthesizer,
      log: (line) => logs.push(line),
    });

    expect(runtime.connectionString).toBe(dbUrl);
    expect(runtime.storage).toBe(fakeStorage);
    expect(logs).toEqual([
      'Resolved target staging via Neon CLI (database + storage).',
      'MP3 encoder: lame (test).',
    ]);
    expect(loadSpeechEngineMock).not.toHaveBeenCalled();
    expect(createSynthesizer).not.toHaveBeenCalled();

    const loaded = await runtime.loadSynthesizer();
    expect(loaded).toBe(fakeSynthesizer);
    expect(loadSpeechEngineMock).toHaveBeenCalledTimes(1);
    expect(createSynthesizer).toHaveBeenCalledWith({
      engine: fakeEngine,
      encoder: sampleEncoder.encoder,
      storage: fakeStorage,
      config: expect.any(Object),
    });
    expect(logs[2]).toMatch(
      /^Loaded supertonic-3 model from \.models[/\\]supertonic-3[/\\]a{40}\.$/,
    );
  });
});

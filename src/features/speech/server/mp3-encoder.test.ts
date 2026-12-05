import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { speechConfig } from '../../../lib/config/speech-config.ts';
import { dockerLameArguments, lameArguments } from '../domain/lame-arguments.ts';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnMock };
});

import { dockerLameEncoder, lameEncoder, type Mp3Output } from './mp3-encoder.ts';
import { resolveLocalMp3Encoder, type CommandProbe } from './speech-runtime.ts';

const output: Mp3Output = {
  bitrateKbps: 32,
  outputSampleRateHz: 44_100,
  comment: 'AI-generated voice (Supertonic 3)',
};

type FakeChild = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
};

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

describe('lameEncoder and dockerLameEncoder', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it('spawns lame without a shell, streams PCM on stdin and collects MP3 on stdout', async () => {
    const child = makeFakeChild();
    const received: Buffer[] = [];
    child.stdin.on('data', (chunk: Buffer) => received.push(chunk));
    child.stdin.on('end', () => {
      child.stdout.write(Buffer.from([0x49, 0x44, 0x33]));
      child.stdout.end(Buffer.from([0xff, 0xfb]));
      child.emit('close', 0, null);
    });
    spawnMock.mockReturnValue(child);

    const pcm = new Uint8Array([1, 2, 3, 4]);
    const mp3 = await lameEncoder(output, '/opt/bin/lame')(pcm, 44_100);

    expect(spawnMock).toHaveBeenCalledWith(
      '/opt/bin/lame',
      lameArguments({ ...output, inputSampleRateHz: 44_100 }),
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    expect(Buffer.concat(received)).toEqual(Buffer.from(pcm));
    expect(mp3).toEqual(new Uint8Array([0x49, 0x44, 0x33, 0xff, 0xfb]));
  });

  it('spawns docker directly with lame entrypoint and streams PCM through stdio', async () => {
    const child = makeFakeChild();
    const received: Buffer[] = [];
    child.stdin.on('data', (chunk: Buffer) => received.push(chunk));
    child.stdin.on('end', () => {
      child.stdout.end(Buffer.from([0xaa, 0xbb, 0xcc]));
      child.emit('close', 0, null);
    });
    spawnMock.mockReturnValue(child);

    const pcm = new Uint8Array([9, 8, 7, 6]);
    const mp3 = await dockerLameEncoder(output, 'custom-worker:test', 'podman')(pcm, 24_000);

    expect(spawnMock).toHaveBeenCalledWith(
      'podman',
      dockerLameArguments({ ...output, inputSampleRateHz: 24_000 }, 'custom-worker:test'),
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    expect(Buffer.concat(received)).toEqual(Buffer.from(pcm));
    expect(mp3).toEqual(new Uint8Array([0xaa, 0xbb, 0xcc]));
  });

  it('rejects with exit code and trimmed stderr when the encoder fails', async () => {
    const child = makeFakeChild();
    child.stdin.on('finish', () => {
      child.stderr.end(Buffer.from('  bad pcm rate  \n'));
      child.emit('close', 2, null);
    });
    spawnMock.mockReturnValue(child);

    await expect(dockerLameEncoder(output)(new Uint8Array(4), 44_100)).rejects.toThrow(
      'docker lame exited with code 2: bad pcm rate',
    );
  });

  it('rejects with the signal name when terminated by a signal', async () => {
    const child = makeFakeChild();
    child.stdin.on('finish', () => {
      child.emit('close', null, 'SIGKILL');
    });
    spawnMock.mockReturnValue(child);

    await expect(lameEncoder(output)(new Uint8Array(4), 44_100)).rejects.toThrow(
      'lame was stopped by SIGKILL',
    );
  });

  it('rejects with startup error when the process cannot be spawned', async () => {
    const child = makeFakeChild();
    spawnMock.mockImplementation(() => {
      queueMicrotask(() => child.emit('error', new Error('ENOENT')));
      return child;
    });

    await expect(dockerLameEncoder(output)(new Uint8Array(4), 44_100)).rejects.toThrow(
      'docker lame could not start: ENOENT',
    );
  });
});

describe('resolveLocalMp3Encoder', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it('uses explicit lameBin when provided and probed successfully', () => {
    const calls: Array<[string, readonly string[]]> = [];
    const probe: CommandProbe = (command, args) => {
      calls.push([command, args]);
      return command === '/custom/lame';
    };

    const resolved = resolveLocalMp3Encoder(speechConfig, {
      lameBin: '/custom/lame',
      env: { LAME_BIN: '/env/lame' },
      probe,
    });

    expect(resolved.description).toBe('local (/custom/lame)');
    expect(calls).toEqual([['/custom/lame', ['--version']]]);
  });

  it('throws without falling back when explicit lameBin or LAME_BIN is unusable', () => {
    const calls: Array<[string, readonly string[]]> = [];
    const probe: CommandProbe = (command, args) => {
      calls.push([command, args]);
      return command === 'lame' || command === 'docker';
    };

    expect(() =>
      resolveLocalMp3Encoder(speechConfig, {
        lameBin: '/missing/lame',
        env: {},
        probe,
      }),
    ).toThrow('/missing/lame');
    expect(calls).toEqual([['/missing/lame', ['--version']]]);

    calls.length = 0;
    expect(() =>
      resolveLocalMp3Encoder(speechConfig, {
        env: { LAME_BIN: '/broken/lame' },
        probe,
      }),
    ).toThrow('/broken/lame');
    expect(calls).toEqual([['/broken/lame', ['--version']]]);
  });

  it('uses LAME_BIN from env when options.lameBin is omitted', () => {
    const probe: CommandProbe = (command) => command === 'C:\\tools\\lame.exe';

    const resolved = resolveLocalMp3Encoder(speechConfig, {
      env: { LAME_BIN: 'C:\\tools\\lame.exe' },
      probe,
    });

    expect(resolved.description).toBe('local (C:\\tools\\lame.exe)');
  });

  it('prefers native lame on PATH before checking Docker', () => {
    const calls: Array<[string, readonly string[]]> = [];
    const probe: CommandProbe = (command, args) => {
      calls.push([command, args]);
      return command === 'lame';
    };

    const resolved = resolveLocalMp3Encoder(speechConfig, { env: {}, probe });

    expect(resolved.description).toBe('local (lame)');
    expect(calls).toEqual([['lame', ['--version']]]);
  });

  it('falls back to the local worker Docker image when native lame is absent', async () => {
    const calls: Array<[string, readonly string[]]> = [];
    const probe: CommandProbe = (command, args) => {
      calls.push([command, args]);
      return command === 'docker' && args[0] === 'image' && args[1] === 'inspect';
    };

    const resolved = resolveLocalMp3Encoder(speechConfig, { env: {}, probe });

    expect(resolved.description).toBe('docker (vexto-worker:local)');
    expect(calls).toEqual([
      ['lame', ['--version']],
      ['docker', ['image', 'inspect', 'vexto-worker:local']],
    ]);

    const child = makeFakeChild();
    child.stdin.on('finish', () => {
      child.stdout.end(Buffer.from([0x01]));
      child.emit('close', 0, null);
    });
    spawnMock.mockReturnValue(child);
    await resolved.encoder(new Uint8Array([0, 0]), 44_100);
    expect(spawnMock).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['run', '--rm', '-i', '--entrypoint', 'lame', 'vexto-worker:local']),
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
  });

  it('throws an actionable error when neither lame nor the worker Docker image is available', () => {
    const probe: CommandProbe = () => false;

    expect(() =>
      resolveLocalMp3Encoder(speechConfig, {
        dockerImage: 'vexto-worker:local',
        env: {},
        probe,
      }),
    ).toThrow(/LAME_BIN.*--lame.*task build-worker/);
  });
});

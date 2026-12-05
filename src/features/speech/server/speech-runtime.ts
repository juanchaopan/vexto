// The production speech engine and encoder, from the speech configuration. The model is read
// from MODEL_DIR: on Cloud Run the mounted model bucket's directory of the pinned revision, on a
// development machine the directory `task model-download` fills. onnxruntime-node and the model
// code load only when the engine does, so a process that never synthesizes never loads them.
import { spawnSync } from 'node:child_process';
import { speechConfig, type SpeechConfig } from '../../../lib/config/speech-config.ts';
import {
  DEFAULT_WORKER_IMAGE,
  dockerLameEncoder,
  lameEncoder,
  type Mp3Encoder,
  type Mp3Output,
} from './mp3-encoder.ts';
import type { SpeechEngine } from './speech-engine.ts';

type Env = Readonly<Record<string, string | undefined>>;

/** Probes whether an external command succeeds with the given arguments. */
export type CommandProbe = (command: string, args: readonly string[]) => boolean;

export type LocalMp3EncoderOptions = {
  lameBin?: string;
  dockerImage?: string;
  dockerCommand?: string;
  env?: Env;
  probe?: CommandProbe;
};

export type ResolvedMp3Encoder = {
  encoder: Mp3Encoder;
  description: string;
};

function defaultProbe(command: string, args: readonly string[]): boolean {
  return spawnSync(command, args, { stdio: 'ignore' }).status === 0;
}

function mp3OutputOf(config: SpeechConfig): Mp3Output {
  return {
    bitrateKbps: config.encoding.bitrateKbps,
    outputSampleRateHz: config.encoding.sampleRateHz,
    comment: config.encoding.comment,
  };
}

/** Loads the speech model from `modelDir` or `env.MODEL_DIR`, reading in the configured voice. */
export async function loadSpeechEngine(
  config: SpeechConfig = speechConfig,
  modelDirOrEnv: string | Env = process.env,
): Promise<SpeechEngine> {
  const modelDir = typeof modelDirOrEnv === 'string' ? modelDirOrEnv : modelDirOrEnv.MODEL_DIR;
  if (!modelDir) {
    throw new Error('MODEL_DIR is not set; it must name the speech model directory.');
  }
  const { loadSupertonic } = await import('./supertonic.ts');
  return loadSupertonic(modelDir, config.voice, {
    language: config.language,
    totalSteps: config.totalSteps,
    speed: config.speed,
  });
}

/** lame with the configured bitrate, sample rate and comment. */
export function configuredEncoder(config: SpeechConfig = speechConfig): Mp3Encoder {
  return lameEncoder(mp3OutputOf(config));
}

function resolveExplicitLame(options: LocalMp3EncoderOptions, env: Env): string {
  if (options.lameBin !== undefined) {
    return options.lameBin.trim();
  }
  return env.LAME_BIN?.trim() ?? '';
}

function resolveConfiguredLame(
  output: Mp3Output,
  lameBin: string,
  probe: CommandProbe,
): ResolvedMp3Encoder {
  if (!probe(lameBin, ['--version'])) {
    throw new Error(
      `Configured lame binary "${lameBin}" is not executable. Check --lame / LAME_BIN or install lame.`,
    );
  }
  return { encoder: lameEncoder(output, lameBin), description: `local (${lameBin})` };
}

/**
 * Resolves an MP3 encoder for local offline use: explicit `--lame` / `LAME_BIN` first (failing
 * if unusable), then native `lame` on PATH, then streaming through `lame` inside the local
 * worker Docker image (`vexto-worker:local`).
 */
export function resolveLocalMp3Encoder(
  config: SpeechConfig = speechConfig,
  options: LocalMp3EncoderOptions = {},
): ResolvedMp3Encoder {
  const probe = options.probe ?? defaultProbe;
  const output = mp3OutputOf(config);
  const explicitLame = resolveExplicitLame(options, options.env ?? process.env);
  if (explicitLame) {
    return resolveConfiguredLame(output, explicitLame, probe);
  }
  if (probe('lame', ['--version'])) {
    return { encoder: lameEncoder(output, 'lame'), description: 'local (lame)' };
  }
  const image = options.dockerImage ?? DEFAULT_WORKER_IMAGE;
  const dockerCommand = options.dockerCommand ?? 'docker';
  if (probe(dockerCommand, ['image', 'inspect', image])) {
    return {
      encoder: dockerLameEncoder(output, image, dockerCommand),
      description: `docker (${image})`,
    };
  }
  throw new Error(
    `No MP3 encoder found. Install lame locally (or set LAME_BIN / --lame), or build the worker image with "task build-worker" (expected image "${image}").`,
  );
}

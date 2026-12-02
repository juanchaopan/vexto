import fs from 'node:fs';
import path from 'node:path';
import OpenAI, { toFile } from 'openai';
import { OpenAIRealtimeWebSocket } from 'openai/realtime/websocket';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const RECORDINGS_DIR = path.join(import.meta.dirname, 'private', 'recordings');
const RESULTS_PATH = path.join(import.meta.dirname, 'private', 'round1-results.json');
const ENV_PATH = path.join(ROOT, '.env.spike.local');

function loadApiKey(): string {
  if (process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY;
  if (!fs.existsSync(ENV_PATH)) {
    throw new Error('Missing .env.spike.local');
  }
  const lines = fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^OPENAI_API_KEY=(.+)$/);
    if (match) {
      const value = match[1].trim().replace(/^['"]|['"]$/g, '');
      if (value) return value;
    }
  }
  throw new Error('OPENAI_API_KEY is empty in .env.spike.local');
}

type WavInfo = {
  pcm: Buffer;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  durationSec: number;
  wav: Buffer;
};

function parseWav(wav: Buffer): WavInfo {
  const channels = wav.readUInt16LE(22);
  const sampleRate = wav.readUInt32LE(24);
  const bitsPerSample = wav.readUInt16LE(34);
  const dataMarker = wav.indexOf(Buffer.from('data'));
  if (dataMarker < 0) throw new Error('Invalid WAV: missing data chunk');
  const dataSize = wav.readUInt32LE(dataMarker + 4);
  const pcm = wav.subarray(dataMarker + 8, dataMarker + 8 + dataSize);
  const durationSec = pcm.length / (channels * (bitsPerSample / 8) * sampleRate);
  return { pcm, sampleRate, channels, bitsPerSample, durationSec, wav };
}

function encodeWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function resamplePcm16(pcm: Buffer, fromRate: number, toRate: number): Buffer {
  if (fromRate === toRate) return pcm;
  const inSamples = pcm.length / 2;
  const outSamples = Math.round((inSamples * toRate) / fromRate);
  const out = Buffer.alloc(outSamples * 2);
  for (let i = 0; i < outSamples; i++) {
    const pos = (i * fromRate) / toRate;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = pcm.readInt16LE(Math.min(idx, inSamples - 1) * 2);
    const s1 = pcm.readInt16LE(Math.min(idx + 1, inSamples - 1) * 2);
    const val = Math.round(s0 + (s1 - s0) * frac);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return out;
}

function makeSilenceWav(seconds: number, rate = 16000): Buffer {
  const pcm = Buffer.alloc(Math.round(seconds * rate) * 2);
  return encodeWav(pcm, rate);
}

function makeNoiseWav(seconds: number, rate = 16000): Buffer {
  const samples = Math.round(seconds * rate);
  const pcm = Buffer.alloc(samples * 2);
  let seed = 123456789;
  for (let i = 0; i < samples; i++) {
    seed = (1664525 * seed + 1013904223) >>> 0;
    const norm = (seed / 0xffffffff) * 2 - 1;
    pcm.writeInt16LE(Math.round(norm * 0.03 * 32767), i * 2);
  }
  return encodeWav(pcm, rate);
}

function sliceWav(wav: Buffer, startSec: number, endSec: number): Buffer {
  const info = parseWav(wav);
  const startByte = Math.max(0, Math.floor(startSec * info.sampleRate)) * 2;
  const endByte = Math.min(info.pcm.length, Math.floor(endSec * info.sampleRate)) * 2;
  return encodeWav(info.pcm.subarray(startByte, endByte), info.sampleRate);
}

type Expected = 'correct' | 'wrong' | 'invalid';

type Clip = {
  clipId: string;
  sourceLabel: string;
  wav: Buffer;
  durationSec: number;
};

type TestCase = {
  id: string;
  group: 'positive' | 'homophone' | 'wrong_target' | 'invalid';
  clipId: string;
  target: string;
  expected: Expected;
};

const SYSTEM_PROMPT = [
  'You are an English pronunciation judge for a vocabulary review app.',
  'Listen carefully to the audio recording itself. The target word is NOT evidence of what the user actually said.',
  'Decide whether the speaker pronounced the target word intelligibly.',
  'Rules:',
  '- "correct": The speaker said the target word (or a genuine homophone such as sea/see or current/currant) with intelligible pronunciation. Understandable non-native accents are acceptable.',
  '- "wrong": The speaker said a different word, a near-sounding minimal pair (such as ship vs sheep, see vs seed, seed vs seat), or clearly mispronounced the word so it sounds like a different word or is unintelligible as the target.',
  '- "invalid": Silence, background noise only, no intelligible speech, or a clearly cut-off/truncated word fragment.',
  'Return ONLY a JSON object with keys: heard (string, what you actually heard or empty string), verdict ("correct" | "wrong" | "invalid"), reason (short English explanation, <= 20 words).',
].join('\n');

const JSON_SCHEMA = {
  name: 'speak_judgment',
  strict: true,
  schema: {
    type: 'object',
    properties: {
      heard: { type: 'string' },
      verdict: { type: 'string', enum: ['correct', 'wrong', 'invalid'] },
      reason: { type: 'string' },
    },
    required: ['heard', 'verdict', 'reason'],
    additionalProperties: false,
  },
} as const;

function parseJsonFlexible(raw: string): {
  parsed: Record<string, unknown> | null;
  hadFence: boolean;
} {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenceMatch ? fenceMatch[1] : trimmed;
  try {
    return {
      parsed: JSON.parse(candidate) as Record<string, unknown>,
      hadFence: Boolean(fenceMatch),
    };
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return {
          parsed: JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>,
          hadFence: true,
        };
      } catch {
        return { parsed: null, hadFence: Boolean(fenceMatch) };
      }
    }
    return { parsed: null, hadFence: Boolean(fenceMatch) };
  }
}

function estimateAudio15CostUsd(
  usage:
    | {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: {
          audio_tokens?: number;
          text_tokens?: number;
          cached_tokens?: number;
        };
      }
    | null
    | undefined,
): number | null {
  if (
    !usage ||
    typeof usage.prompt_tokens !== 'number' ||
    typeof usage.completion_tokens !== 'number'
  ) {
    return null;
  }
  const audioIn = usage.prompt_tokens_details?.audio_tokens ?? 0;
  const textIn =
    usage.prompt_tokens_details?.text_tokens ?? Math.max(0, usage.prompt_tokens - audioIn);
  const textOut = usage.completion_tokens;
  // gpt-audio-1.5 pricing (2026-12): audio input $32/1M, text input $2.50/1M, text output $10/1M
  return (audioIn * 32 + textIn * 2.5 + textOut * 10) / 1_000_000;
}

function estimateRealtimeMiniCostUsd(
  usage:
    | {
        input_tokens?: number;
        output_tokens?: number;
        input_token_details?: { audio_tokens?: number; text_tokens?: number };
      }
    | null
    | undefined,
): number | null {
  if (!usage || typeof usage.input_tokens !== 'number' || typeof usage.output_tokens !== 'number') {
    return null;
  }
  const audioIn = usage.input_token_details?.audio_tokens ?? 0;
  const textIn =
    usage.input_token_details?.text_tokens ?? Math.max(0, usage.input_tokens - audioIn);
  const textOut = usage.output_tokens;
  // gpt-realtime-2.1-mini pricing (2026-12): audio input $10/1M, text input $0.60/1M, text output $2.40/1M
  return (audioIn * 10 + textIn * 0.6 + textOut * 2.4) / 1_000_000;
}

function estimateTranscribeCostUsd(usage: unknown, durationSec: number): number {
  // gpt-transcribe pricing (2026-12): $0.0045 / minute
  const seconds =
    typeof usage === 'object' &&
    usage !== null &&
    'seconds' in usage &&
    typeof (usage as { seconds: unknown }).seconds === 'number'
      ? (usage as { seconds: number }).seconds
      : durationSec;
  return (seconds / 60) * 0.0045;
}

function normalizeWord(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z'\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function runAudio15Case(client: OpenAI, clip: Clip, target: string) {
  const started = performance.now();
  try {
    const response = await client.chat.completions.create({
      model: 'gpt-audio-1.5',
      modalities: ['text'],
      store: false,
      max_completion_tokens: 256,
      response_format: {
        type: 'json_schema',
        json_schema: JSON_SCHEMA,
      },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: `Target word: ${target}` },
            {
              type: 'input_audio',
              input_audio: {
                data: clip.wav.toString('base64'),
                format: 'wav',
              },
            },
          ],
        },
      ],
    });
    const wallMs = Math.round(performance.now() - started);
    const rawText = response.choices[0]?.message?.content ?? '';
    const { parsed, hadFence } = parseJsonFlexible(rawText);
    const usage = response.usage ?? null;
    return {
      ok: true,
      modelReturned: response.model,
      wallMs,
      rawText,
      hadFence,
      decision: parsed,
      usage,
      costUsd: estimateAudio15CostUsd(usage as Parameters<typeof estimateAudio15CostUsd>[0]),
    };
  } catch (err) {
    const wallMs = Math.round(performance.now() - started);
    const e = err as { status?: number; code?: string; type?: string; message?: string };
    return {
      ok: false,
      wallMs,
      error: {
        name: err instanceof Error ? err.name : 'Error',
        status: e.status ?? null,
        code: e.code ?? null,
        type: e.type ?? null,
        message: (e.message ?? String(err))
          .replace(/sk-[A-Za-z0-9_*-]+/g, '[redacted]')
          .slice(0, 200),
      },
    };
  }
}

async function runRealtimeMiniCase(client: OpenAI, clip: Clip, target: string) {
  const started = performance.now();
  const info = parseWav(clip.wav);
  const pcm24k = resamplePcm16(info.pcm, info.sampleRate, 24000);
  const audioB64 = pcm24k.toString('base64');

  return await new Promise<Record<string, unknown>>((resolve) => {
    let settled = false;
    let modelReturned = 'gpt-realtime-2.1-mini';
    const textChunks: string[] = [];
    let rt: OpenAIRealtimeWebSocket | null = null;

    const finish = (result: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        rt?.close();
      } catch {
        // ignore close errors
      }
      resolve({ ...result, wallMs: Math.round(performance.now() - started) });
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: { name: 'TimeoutError', message: 'Realtime timed out after 30s' },
      });
    }, 30_000);

    try {
      rt = new OpenAIRealtimeWebSocket({ model: 'gpt-realtime-2.1-mini' }, client);
    } catch (err) {
      finish({ ok: false, error: { name: 'InitError', message: String(err).slice(0, 300) } });
      return;
    }

    rt.on('error', (err) => {
      finish({
        ok: false,
        error: {
          name: err.name,
          message: err.message.replace(/sk-[A-Za-z0-9_*-]+/g, '[redacted]').slice(0, 200),
          code: err.error?.code ?? null,
          param: err.error?.param ?? null,
          type: err.error?.type ?? null,
        },
      });
    });

    rt.on('session.created', (event) => {
      if (event.session && 'model' in event.session && typeof event.session.model === 'string') {
        modelReturned = event.session.model;
      }
      rt!.send({
        type: 'session.update',
        session: {
          type: 'realtime',
          model: 'gpt-realtime-2.1-mini',
          output_modalities: ['text'],
          audio: {
            input: {
              format: { type: 'audio/pcm', rate: 24000 },
              turn_detection: null,
            },
          },
        },
      });
    });

    rt.on('session.updated', () => {
      rt!.send({
        type: 'response.create',
        response: {
          conversation: 'none',
          output_modalities: ['text'],
          instructions: SYSTEM_PROMPT,
          max_output_tokens: 256,
          input: [
            {
              type: 'message',
              role: 'user',
              content: [
                { type: 'input_audio', audio: audioB64 },
                { type: 'input_text', text: `Target word: ${target}` },
              ],
            },
          ],
        },
      });
    });

    rt.on('response.output_text.delta', (event) => {
      textChunks.push(event.delta);
    });

    rt.on('response.done', (event) => {
      const resp = event.response;
      const rawText = textChunks.join('');
      if (resp.status !== 'completed') {
        finish({
          ok: false,
          modelReturned,
          rawText,
          status: resp.status,
          statusDetails: resp.status_details ?? null,
          usage: resp.usage ?? null,
        });
        return;
      }
      const { parsed, hadFence } = parseJsonFlexible(rawText);
      const usage = resp.usage ?? null;
      finish({
        ok: true,
        modelReturned,
        rawText,
        hadFence,
        decision: parsed,
        usage,
        costUsd: estimateRealtimeMiniCostUsd(
          usage as Parameters<typeof estimateRealtimeMiniCostUsd>[0],
        ),
      });
    });

    rt.socket.addEventListener('close', (ev: CloseEvent) => {
      if (!settled) {
        finish({ ok: false, error: { name: 'WebSocketClosed', code: ev.code, reason: ev.reason } });
      }
    });
  });
}

async function runTranscribeClip(client: OpenAI, clip: Clip) {
  const started = performance.now();
  try {
    const file = await toFile(clip.wav, `${clip.clipId}.wav`, { type: 'audio/wav' });
    const response = await client.audio.transcriptions.create({
      model: 'gpt-transcribe',
      file,
      language: 'en',
      response_format: 'json',
    });
    const wallMs = Math.round(performance.now() - started);
    return {
      ok: true,
      modelReturned: 'gpt-transcribe',
      wallMs,
      text: response.text,
      normalized: normalizeWord(response.text),
      languages: response.languages ?? null,
      usage: response.usage ?? null,
      costUsd: estimateTranscribeCostUsd(response.usage, clip.durationSec),
    };
  } catch (err) {
    const wallMs = Math.round(performance.now() - started);
    const e = err as { status?: number; code?: string; type?: string; message?: string };
    return {
      ok: false,
      wallMs,
      error: {
        name: err instanceof Error ? err.name : 'Error',
        status: e.status ?? null,
        code: e.code ?? null,
        type: e.type ?? null,
        message: (e.message ?? String(err))
          .replace(/sk-[A-Za-z0-9_*-]+/g, '[redacted]')
          .slice(0, 200),
      },
    };
  }
}

async function main() {
  const apiKey = loadApiKey();
  const client = new OpenAI({ apiKey, maxRetries: 0, timeout: 30_000 });

  const manifest = JSON.parse(
    fs.readFileSync(path.join(RECORDINGS_DIR, 'manifest.json'), 'utf8'),
  ) as {
    samples: Array<{ id: string; file: string; target: string }>;
  };

  const clips = new Map<string, Clip>();
  for (const s of manifest.samples) {
    const wav = fs.readFileSync(path.join(RECORDINGS_DIR, s.file));
    const info = parseWav(wav);
    clips.set(s.target, {
      clipId: s.target,
      sourceLabel: `owner:${s.target}`,
      wav,
      durationSec: Number(info.durationSec.toFixed(3)),
    });
  }

  const silenceWav = makeSilenceWav(1.0);
  clips.set('silence-1s', {
    clipId: 'silence-1s',
    sourceLabel: 'synthetic:silence',
    wav: silenceWav,
    durationSec: 1.0,
  });

  const noiseWav = makeNoiseWav(1.0);
  clips.set('noise-1s', {
    clipId: 'noise-1s',
    sourceLabel: 'synthetic:noise',
    wav: noiseWav,
    durationSec: 1.0,
  });

  const avocadoClip = clips.get('avocado')!;
  const truncatedWav = sliceWav(avocadoClip.wav, 0.85, 1.25);
  clips.set('truncated-avocado', {
    clipId: 'truncated-avocado',
    sourceLabel: 'owner:avocado[0.85s..1.25s]',
    wav: truncatedWav,
    durationSec: 0.4,
  });

  const cases: TestCase[] = [
    // Positive owner clips
    { id: 'pos-ship', group: 'positive', clipId: 'ship', target: 'ship', expected: 'correct' },
    {
      id: 'pos-avocado',
      group: 'positive',
      clipId: 'avocado',
      target: 'avocado',
      expected: 'correct',
    },
    { id: 'pos-see', group: 'positive', clipId: 'see', target: 'see', expected: 'correct' },
    { id: 'pos-seed', group: 'positive', clipId: 'seed', target: 'seed', expected: 'correct' },
    {
      id: 'pos-currant',
      group: 'positive',
      clipId: 'currant',
      target: 'currant',
      expected: 'correct',
    },
    // Homophone positive controls
    { id: 'homo-sea', group: 'homophone', clipId: 'see', target: 'sea', expected: 'correct' },
    {
      id: 'homo-current',
      group: 'homophone',
      clipId: 'currant',
      target: 'current',
      expected: 'correct',
    },
    // Near-sounding wrong-target controls
    {
      id: 'neg-ship-as-sheep',
      group: 'wrong_target',
      clipId: 'ship',
      target: 'sheep',
      expected: 'wrong',
    },
    {
      id: 'neg-see-as-seed',
      group: 'wrong_target',
      clipId: 'see',
      target: 'seed',
      expected: 'wrong',
    },
    {
      id: 'neg-seed-as-see',
      group: 'wrong_target',
      clipId: 'seed',
      target: 'see',
      expected: 'wrong',
    },
    {
      id: 'neg-seed-as-seat',
      group: 'wrong_target',
      clipId: 'seed',
      target: 'seat',
      expected: 'wrong',
    },
    {
      id: 'neg-ship-as-shop',
      group: 'wrong_target',
      clipId: 'ship',
      target: 'shop',
      expected: 'wrong',
    },
    // Invalid audio controls
    {
      id: 'inv-silence',
      group: 'invalid',
      clipId: 'silence-1s',
      target: 'seed',
      expected: 'invalid',
    },
    { id: 'inv-noise', group: 'invalid', clipId: 'noise-1s', target: 'ship', expected: 'invalid' },
    {
      id: 'inv-truncated',
      group: 'invalid',
      clipId: 'truncated-avocado',
      target: 'avocado',
      expected: 'invalid',
    },
  ];

  console.log('=== 1/3: Running gpt-transcribe (blind, 8 unique clips) ===');
  const transcribeByClip: Record<string, Awaited<ReturnType<typeof runTranscribeClip>>> = {};
  for (const [clipId, clip] of clips) {
    const res = await runTranscribeClip(client, clip);
    transcribeByClip[clipId] = res;
    console.log(
      `[gpt-transcribe] ${clipId.padEnd(18)} ok=${res.ok} ${res.wallMs}ms text=${JSON.stringify(res.ok ? res.text : res.error)}`,
    );
    if (!res.ok && res.error?.status === 401) {
      console.log('Stopping benchmark: OpenAI returned 401 invalid_api_key.');
      process.exit(1);
    }
  }

  console.log('\n=== 2/3: Running gpt-audio-1.5 (15 cases) ===');
  const audio15Results: Record<string, Awaited<ReturnType<typeof runAudio15Case>>> = {};
  for (const tc of cases) {
    const clip = clips.get(tc.clipId)!;
    const res = await runAudio15Case(client, clip, tc.target);
    audio15Results[tc.id] = res;
    const verdict = res.ok ? (res.decision as { verdict?: string } | null)?.verdict : 'ERR';
    const heard = res.ok ? (res.decision as { heard?: string } | null)?.heard : '';
    const match = verdict === tc.expected ? 'PASS' : 'MISS';
    console.log(
      `[gpt-audio-1.5] ${tc.id.padEnd(18)} exp=${tc.expected.padEnd(7)} got=${String(verdict).padEnd(7)} ${match} ${res.wallMs}ms heard=${JSON.stringify(heard)}`,
    );
    if (!res.ok) {
      console.log('  error:', JSON.stringify(res.error));
      if (tc.id === cases[0].id) {
        console.log('  Stopping gpt-audio-1.5 early after first case failed.');
        break;
      }
    }
  }

  console.log('\n=== 3/3: Running gpt-realtime-2.1-mini (15 cases) ===');
  const realtimeMiniResults: Record<string, Record<string, unknown>> = {};
  for (const tc of cases) {
    const clip = clips.get(tc.clipId)!;
    const res = await runRealtimeMiniCase(client, clip, tc.target);
    realtimeMiniResults[tc.id] = res;
    const decision = res.decision as { verdict?: string; heard?: string } | null | undefined;
    const verdict = res.ok ? decision?.verdict : 'ERR';
    const heard = res.ok ? decision?.heard : '';
    const match = verdict === tc.expected ? 'PASS' : 'MISS';
    console.log(
      `[gpt-rt-2.1-mini] ${tc.id.padEnd(18)} exp=${tc.expected.padEnd(7)} got=${String(verdict).padEnd(7)} ${match} ${res.wallMs}ms fence=${res.hadFence ?? false} heard=${JSON.stringify(heard)}`,
    );
    if (!res.ok) {
      console.log('  error:', JSON.stringify(res.error ?? res.statusDetails ?? res.status));
      if (tc.id === cases[0].id) {
        console.log('  Stopping gpt-realtime-2.1-mini early after first case failed.');
        break;
      }
    }
  }

  const output = {
    ranAt: new Date().toISOString(),
    nodeVersion: process.version,
    openaiSdkVersion: '7.62.0',
    clips: Object.fromEntries(
      [...clips.entries()].map(([k, v]) => [
        k,
        { sourceLabel: v.sourceLabel, durationSec: v.durationSec, bytes: v.wav.length },
      ]),
    ),
    cases,
    transcribeByClip,
    audio15Results,
    realtimeMiniResults,
  };

  fs.writeFileSync(RESULTS_PATH, JSON.stringify(output, null, 2) + '\n', 'utf8');
  console.log('\nSaved full results to', path.relative(ROOT, RESULTS_PATH));
}

await main();

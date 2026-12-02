import fs from 'node:fs';
import path from 'node:path';
import OpenAI from 'openai';
import { OpenAIRealtimeWebSocket } from 'openai/realtime/websocket';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const RECORDINGS_DIR = path.join(import.meta.dirname, 'private', 'recordings');
const RESULTS_PATH = path.join(import.meta.dirname, 'private', 'round1b-results.json');
const ENV_PATH = path.join(ROOT, '.env.spike.local');

function loadApiKey(): string {
  if (process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY;
  const lines = fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^OPENAI_API_KEY=(.+)$/);
    if (match) {
      const value = match[1].trim().replace(/^['"]|['"]$/g, '');
      if (value) return value;
    }
  }
  throw new Error('OPENAI_API_KEY is empty');
}

function parseWav(wav: Buffer) {
  const channels = wav.readUInt16LE(22);
  const sampleRate = wav.readUInt32LE(24);
  const bitsPerSample = wav.readUInt16LE(34);
  const dataMarker = wav.indexOf(Buffer.from('data'));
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
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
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
  return encodeWav(Buffer.alloc(Math.round(seconds * rate) * 2), rate);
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

const SYSTEM_PROMPT = [
  'You are an English pronunciation judge for a vocabulary review app.',
  'Listen carefully to the audio recording itself. The target word is NOT evidence of what the user actually said.',
  'Decide whether the speaker pronounced the target word intelligibly.',
  'Rules:',
  '- "correct": The speaker said the target word (or a genuine homophone such as sea/see or current/currant) with intelligible pronunciation. Understandable non-native accents are acceptable.',
  '- "wrong": The speaker said a different word, a near-sounding minimal pair (such as ship vs sheep, see vs seed, seed vs seat), or clearly mispronounced the word so it sounds like a different word or is unintelligible as the target.',
  '- "invalid": Silence, background noise only, no intelligible speech, or a clearly cut-off/truncated word fragment.',
  'Submit your judgment using the submit_judgment tool (or JSON with keys: heard, verdict, reason).',
].join('\n');

const TOOL_SCHEMA = {
  type: 'object',
  properties: {
    heard: {
      type: 'string',
      description: 'What word or sound you actually heard, or empty string if silent/noise.',
    },
    verdict: { type: 'string', enum: ['correct', 'wrong', 'invalid'] },
    reason: { type: 'string', description: 'Short explanation (<= 20 words).' },
  },
  required: ['heard', 'verdict', 'reason'],
  additionalProperties: false,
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
        prompt_tokens_details?: { audio_tokens?: number; text_tokens?: number };
      }
    | null
    | undefined,
): number | null {
  if (
    !usage ||
    typeof usage.prompt_tokens !== 'number' ||
    typeof usage.completion_tokens !== 'number'
  )
    return null;
  const audioIn = usage.prompt_tokens_details?.audio_tokens ?? 0;
  const textIn =
    usage.prompt_tokens_details?.text_tokens ?? Math.max(0, usage.prompt_tokens - audioIn);
  const textOut = usage.completion_tokens;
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
  if (!usage || typeof usage.input_tokens !== 'number' || typeof usage.output_tokens !== 'number')
    return null;
  const audioIn = usage.input_token_details?.audio_tokens ?? 0;
  const textIn =
    usage.input_token_details?.text_tokens ?? Math.max(0, usage.input_tokens - audioIn);
  const textOut = usage.output_tokens;
  return (audioIn * 10 + textIn * 0.6 + textOut * 2.4) / 1_000_000;
}

type Clip = { clipId: string; wav: Buffer; durationSec: number };

async function runAudio15WithTools(client: OpenAI, clip: Clip, target: string) {
  const started = performance.now();
  try {
    const response = await client.chat.completions.create({
      model: 'gpt-audio-1.5',
      modalities: ['text'],
      store: false,
      max_completion_tokens: 256,
      tools: [
        {
          type: 'function',
          function: {
            name: 'submit_judgment',
            description: 'Submit pronunciation judgment for the recording.',
            strict: true,
            parameters: TOOL_SCHEMA,
          },
        },
      ],
      tool_choice: { type: 'function', function: { name: 'submit_judgment' } },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: `Target word: ${target}` },
            {
              type: 'input_audio',
              input_audio: { data: clip.wav.toString('base64'), format: 'wav' },
            },
          ],
        },
      ],
    });
    const wallMs = Math.round(performance.now() - started);
    const msg = response.choices[0]?.message;
    const call = msg?.tool_calls?.[0];
    const rawArgs = call && 'function' in call ? call.function.arguments : (msg?.content ?? '');
    const { parsed } = parseJsonFlexible(rawArgs);
    return {
      ok: true,
      mode: 'tools',
      modelReturned: response.model,
      wallMs,
      rawText: rawArgs,
      decision: parsed,
      usage: response.usage ?? null,
      costUsd: estimateAudio15CostUsd(
        response.usage as Parameters<typeof estimateAudio15CostUsd>[0],
      ),
    };
  } catch (err) {
    const wallMs = Math.round(performance.now() - started);
    const e = err as { status?: number; code?: string; type?: string; message?: string };
    return {
      ok: false,
      mode: 'tools',
      wallMs,
      error: {
        status: e.status ?? null,
        code: e.code ?? null,
        type: e.type ?? null,
        message: (e.message ?? String(err))
          .replace(/sk-[A-Za-z0-9_*-]+/g, '[redacted]')
          .slice(0, 250),
      },
    };
  }
}

async function runAudio15PlainJson(client: OpenAI, clip: Clip, target: string) {
  const started = performance.now();
  try {
    const response = await client.chat.completions.create({
      model: 'gpt-audio-1.5',
      modalities: ['text'],
      store: false,
      max_completion_tokens: 256,
      messages: [
        {
          role: 'system',
          content:
            SYSTEM_PROMPT +
            '\nReturn ONLY raw JSON without markdown code fences: {"heard":"...","verdict":"correct|wrong|invalid","reason":"..."}',
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: `Target word: ${target}` },
            {
              type: 'input_audio',
              input_audio: { data: clip.wav.toString('base64'), format: 'wav' },
            },
          ],
        },
      ],
    });
    const wallMs = Math.round(performance.now() - started);
    const rawText = response.choices[0]?.message?.content ?? '';
    const { parsed, hadFence } = parseJsonFlexible(rawText);
    return {
      ok: true,
      mode: 'plain_json',
      modelReturned: response.model,
      wallMs,
      rawText,
      hadFence,
      decision: parsed,
      usage: response.usage ?? null,
      costUsd: estimateAudio15CostUsd(
        response.usage as Parameters<typeof estimateAudio15CostUsd>[0],
      ),
    };
  } catch (err) {
    const wallMs = Math.round(performance.now() - started);
    const e = err as { status?: number; code?: string; type?: string; message?: string };
    return {
      ok: false,
      mode: 'plain_json',
      wallMs,
      error: {
        status: e.status ?? null,
        code: e.code ?? null,
        type: e.type ?? null,
        message: (e.message ?? String(err))
          .replace(/sk-[A-Za-z0-9_*-]+/g, '[redacted]')
          .slice(0, 250),
      },
    };
  }
}

async function runRealtimeMiniWithTools(client: OpenAI, clip: Clip, target: string) {
  const started = performance.now();
  const info = parseWav(clip.wav);
  const pcm24k = resamplePcm16(info.pcm, info.sampleRate, 24000);
  const audioB64 = pcm24k.toString('base64');

  return await new Promise<Record<string, unknown>>((resolve) => {
    let settled = false;
    let modelReturned = 'gpt-realtime-2.1-mini';
    let rt: OpenAIRealtimeWebSocket | null = null;

    const finish = (result: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        rt?.close();
      } catch {
        // ignore
      }
      resolve({ ...result, wallMs: Math.round(performance.now() - started) });
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: { name: 'TimeoutError', message: 'Timed out after 30s' } });
    }, 30_000);

    rt = new OpenAIRealtimeWebSocket({ model: 'gpt-realtime-2.1-mini' }, client);

    rt.on('error', (err) => {
      finish({
        ok: false,
        error: {
          name: err.name,
          message: err.message.replace(/sk-[A-Za-z0-9_*-]+/g, '[redacted]').slice(0, 250),
          code: err.error?.code ?? null,
          param: err.error?.param ?? null,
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
          tools: [
            {
              type: 'function',
              name: 'submit_judgment',
              description: 'Submit pronunciation judgment for the recording.',
              parameters: TOOL_SCHEMA,
            },
          ],
          tool_choice: { type: 'function', name: 'submit_judgment' },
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
          max_output_tokens: 512,
          tools: [
            {
              type: 'function',
              name: 'submit_judgment',
              description: 'Submit pronunciation judgment for the recording.',
              parameters: TOOL_SCHEMA,
            },
          ],
          tool_choice: { type: 'function', name: 'submit_judgment' },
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

    rt.on('response.done', (event) => {
      const resp = event.response;
      const outputs = resp.output ?? [];
      let rawArgs = '';
      for (const item of outputs) {
        if (
          item.type === 'function_call' &&
          'arguments' in item &&
          typeof item.arguments === 'string'
        ) {
          rawArgs = item.arguments;
          break;
        }
        if (item.type === 'message' && 'content' in item && Array.isArray(item.content)) {
          for (const part of item.content) {
            if (part.type === 'output_text' && 'text' in part && typeof part.text === 'string') {
              rawArgs += part.text;
            }
          }
        }
      }
      if (resp.status !== 'completed') {
        finish({
          ok: false,
          modelReturned,
          status: resp.status,
          statusDetails: resp.status_details ?? null,
          outputs,
          usage: resp.usage ?? null,
        });
        return;
      }
      const { parsed } = parseJsonFlexible(rawArgs);
      finish({
        ok: true,
        modelReturned,
        rawText: rawArgs,
        decision: parsed,
        outputTypes: outputs.map((o) => o.type),
        usage: resp.usage ?? null,
        costUsd: estimateRealtimeMiniCostUsd(
          resp.usage as Parameters<typeof estimateRealtimeMiniCostUsd>[0],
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

async function main() {
  const client = new OpenAI({ apiKey: loadApiKey(), maxRetries: 0, timeout: 30_000 });
  const manifest = JSON.parse(
    fs.readFileSync(path.join(RECORDINGS_DIR, 'manifest.json'), 'utf8'),
  ) as {
    samples: Array<{ id: string; file: string; target: string }>;
  };

  const clips = new Map<string, Clip>();
  for (const s of manifest.samples) {
    const wav = fs.readFileSync(path.join(RECORDINGS_DIR, s.file));
    clips.set(s.target, {
      clipId: s.target,
      wav,
      durationSec: Number(parseWav(wav).durationSec.toFixed(3)),
    });
  }
  clips.set('silence-1s', { clipId: 'silence-1s', wav: makeSilenceWav(1.0), durationSec: 1.0 });
  clips.set('noise-1s', { clipId: 'noise-1s', wav: makeNoiseWav(1.0), durationSec: 1.0 });
  clips.set('truncated-avocado', {
    clipId: 'truncated-avocado',
    wav: sliceWav(clips.get('avocado')!.wav, 0.85, 1.25),
    durationSec: 0.4,
  });

  const cases = [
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
    { id: 'homo-sea', group: 'homophone', clipId: 'see', target: 'sea', expected: 'correct' },
    {
      id: 'homo-current',
      group: 'homophone',
      clipId: 'currant',
      target: 'current',
      expected: 'correct',
    },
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
  ] as const;

  console.log('=== 1/2: Running gpt-audio-1.5 (probing tools first, fallback to plain JSON) ===');
  const audio15Results: Record<string, Record<string, unknown>> = {};
  let useToolsForAudio15 = true;
  for (const tc of cases) {
    const clip = clips.get(tc.clipId)!;
    let res: Record<string, unknown> = useToolsForAudio15
      ? await runAudio15WithTools(client, clip, tc.target)
      : await runAudio15PlainJson(client, clip, tc.target);
    if (tc.id === cases[0].id && !res.ok && useToolsForAudio15) {
      console.log('  gpt-audio-1.5 tools probe failed:', JSON.stringify(res.error));
      console.log('  Falling back to plain JSON prompt for gpt-audio-1.5...');
      useToolsForAudio15 = false;
      res = await runAudio15PlainJson(client, clip, tc.target);
    }
    audio15Results[tc.id] = res;
    const dec = res.decision as
      { verdict?: string; heard?: string; reason?: string } | null | undefined;
    const verdict = res.ok ? dec?.verdict : 'ERR';
    const match = verdict === tc.expected ? 'PASS' : 'MISS';
    console.log(
      `[gpt-audio-1.5/${res.mode}] ${tc.id.padEnd(18)} exp=${tc.expected.padEnd(7)} got=${String(verdict).padEnd(7)} ${match} ${res.wallMs}ms heard=${JSON.stringify(dec?.heard)} reason=${JSON.stringify(dec?.reason)}`,
    );
    if (!res.ok) {
      console.log('  error:', JSON.stringify(res.error));
      break;
    }
  }

  console.log('\n=== 2/2: Running gpt-realtime-2.1-mini (with function tool_choice) ===');
  const realtimeMiniResults: Record<string, Record<string, unknown>> = {};
  for (const tc of cases) {
    const clip = clips.get(tc.clipId)!;
    const res = await runRealtimeMiniWithTools(client, clip, tc.target);
    realtimeMiniResults[tc.id] = res;
    const dec = res.decision as
      { verdict?: string; heard?: string; reason?: string } | null | undefined;
    const verdict = res.ok ? dec?.verdict : 'ERR';
    const match = verdict === tc.expected ? 'PASS' : 'MISS';
    console.log(
      `[gpt-rt-2.1-mini/tool] ${tc.id.padEnd(18)} exp=${tc.expected.padEnd(7)} got=${String(verdict).padEnd(7)} ${match} ${res.wallMs}ms heard=${JSON.stringify(dec?.heard)} reason=${JSON.stringify(dec?.reason)}`,
    );
    if (!res.ok) {
      console.log('  error:', JSON.stringify(res.error ?? res.statusDetails ?? res.status));
      if (tc.id === cases[0].id) break;
    }
  }

  fs.writeFileSync(
    RESULTS_PATH,
    JSON.stringify(
      { ranAt: new Date().toISOString(), audio15Results, realtimeMiniResults },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  console.log('\nSaved round1b results to', path.relative(ROOT, RESULTS_PATH));
}

await main();

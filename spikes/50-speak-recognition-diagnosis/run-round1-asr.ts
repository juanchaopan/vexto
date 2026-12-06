// Round 1: Benchmark all OpenAI blind transcription models on all saved real recordings
// plus synthetic silence and white-noise invalid controls.
import fs from 'node:fs';
import path from 'node:path';
import OpenAI, { toFile } from 'openai';
import {
  baseMimeType,
  extensionForSpeakAudioMime,
  normalizeSpokenText,
} from '../../src/features/review/domain/speak.ts';

const SPIKE_DIR = import.meta.dirname;
const ROOT = path.resolve(SPIKE_DIR, '..', '..');
const RECORDINGS_DIR = path.join(SPIKE_DIR, 'private', 'recordings');
const OUT_PATH = path.join(SPIKE_DIR, 'private', 'round1-asr-results.json');

function loadOpenAiKey(): string {
  if (process.env.OPENAI_API_KEY?.trim()) return process.env.OPENAI_API_KEY.trim();
  for (const filename of ['.env.spike.local', '.env.local']) {
    const filePath = path.join(ROOT, filename);
    if (!fs.existsSync(filePath)) continue;
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const match = line.match(/^OPENAI_API_KEY=(.+)$/);
      if (match) {
        const value = match[1].trim().replace(/^['"]|['"]$/g, '');
        if (value) return value;
      }
    }
  }
  throw new Error('Missing OPENAI_API_KEY');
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

function makeSilenceWav(sec = 1.5, sr = 16000): Uint8Array {
  return new Uint8Array(encodeWav(Buffer.alloc(Math.round(sec * sr) * 2), sr));
}

function makeNoiseWav(sec = 1.5, sr = 16000): Uint8Array {
  const samples = Math.round(sec * sr);
  const pcm = Buffer.alloc(samples * 2);
  let seed = 123456789;
  for (let i = 0; i < samples; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const v = ((seed / 0xffffffff) * 2 - 1) * 800;
    pcm.writeInt16LE(Math.round(v), i * 2);
  }
  return new Uint8Array(encodeWav(pcm, sr));
}

type Sample = {
  id: string;
  caseLabel: string;
  target: string;
  acceptedForms: string[];
  expected: string;
  mimeType: string;
  bytes: Uint8Array;
};

function loadSamples(): Sample[] {
  const samples: Sample[] = [];
  const files = fs.readdirSync(RECORDINGS_DIR).sort();
  const seenAudio = new Set<string>();

  for (const f of files.filter((x) => x.endsWith('.json'))) {
    const rec = JSON.parse(fs.readFileSync(path.join(RECORDINGS_DIR, f), 'utf8'));
    const audioPath = path.join(RECORDINGS_DIR, rec.meta.audioFile);
    if (!fs.existsSync(audioPath)) continue;
    seenAudio.add(rec.meta.audioFile);
    samples.push({
      id: rec.meta.id,
      caseLabel: rec.meta.caseLabel,
      target: rec.meta.target,
      acceptedForms: rec.meta.acceptedForms,
      expected: rec.meta.expected,
      mimeType: rec.meta.mimeType,
      bytes: new Uint8Array(fs.readFileSync(audioPath)),
    });
  }

  // Include the 3 initial pos-phishing-resistant .webm files saved before API key was updated
  for (const f of files.filter((x) => x.endsWith('.webm') && !seenAudio.has(x))) {
    samples.push({
      id: f.replace(/\.webm$/, ''),
      caseLabel: 'pos-phishing-resistant',
      target: 'phishing-resistant',
      acceptedForms: ['phishing-resistant'],
      expected: 'correct',
      mimeType: 'audio/webm;codecs=opus',
      bytes: new Uint8Array(fs.readFileSync(path.join(RECORDINGS_DIR, f))),
    });
  }

  samples.push({
    id: 'inv-silence-1.5s',
    caseLabel: 'inv-silence',
    target: 'obligation',
    acceptedForms: ['obligation', 'obligations'],
    expected: 'invalid',
    mimeType: 'audio/wav',
    bytes: makeSilenceWav(1.5),
  });
  samples.push({
    id: 'inv-noise-1.5s',
    caseLabel: 'inv-noise',
    target: 'phishing-resistant',
    acceptedForms: ['phishing-resistant'],
    expected: 'invalid',
    mimeType: 'audio/wav',
    bytes: makeNoiseWav(1.5),
  });

  return samples.sort((a, b) => a.id.localeCompare(b.id));
}

type ModelConfig = {
  name: string;
  model: string;
  prompt?: string;
  temperature?: number;
  response_format?: 'json' | 'verbose_json';
};

const MODELS: ModelConfig[] = [
  { name: 'gpt-transcribe (baseline)', model: 'gpt-transcribe', response_format: 'json' },
  {
    name: 'gpt-transcribe (temp=0 + neutral prompt)',
    model: 'gpt-transcribe',
    temperature: 0,
    prompt: 'Single English vocabulary word or short phrase spoken in isolation.',
    response_format: 'json',
  },
  {
    name: 'gpt-4o-transcribe',
    model: 'gpt-4o-transcribe',
    temperature: 0,
    response_format: 'json',
  },
  {
    name: 'gpt-4o-mini-transcribe-2025-12-15',
    model: 'gpt-4o-mini-transcribe-2025-12-15',
    temperature: 0,
    response_format: 'json',
  },
  {
    name: 'whisper-1',
    model: 'whisper-1',
    temperature: 0,
    response_format: 'verbose_json',
  },
];

const openai = new OpenAI({ apiKey: loadOpenAiKey(), maxRetries: 1 });
const samples = loadSamples();
console.log(`Loaded ${samples.length} samples.`);

const results: Record<string, unknown[]> = {};

for (const cfg of MODELS) {
  console.log(`\n=== ${cfg.name} ===`);
  const rows: unknown[] = [];
  for (const s of samples) {
    const baseMime = baseMimeType(s.mimeType);
    const ext = extensionForSpeakAudioMime(baseMime);
    const file = await toFile(s.bytes, `recording.${ext}`, { type: baseMime });
    const t0 = performance.now();
    try {
      const resp = (await openai.audio.transcriptions.create(
        {
          model: cfg.model,
          file,
          language: 'en',
          response_format: cfg.response_format ?? 'json',
          ...(cfg.temperature !== undefined ? { temperature: cfg.temperature } : {}),
          ...(cfg.prompt !== undefined ? { prompt: cfg.prompt } : {}),
        },
        { timeout: 20_000 },
      )) as unknown as Record<string, unknown>;
      const ms = Math.round(performance.now() - t0);
      const text = typeof resp.text === 'string' ? resp.text : '';
      const languages = Array.isArray(resp.languages) ? resp.languages : undefined;
      const usage = resp.usage;
      const segs = Array.isArray(resp.segments)
        ? (resp.segments as Record<string, unknown>[]).map((g) => ({
            text: g.text,
            no_speech_prob: g.no_speech_prob,
            avg_logprob: g.avg_logprob,
          }))
        : undefined;
      const norm = normalizeSpokenText(text);
      const exact = s.acceptedForms.some((af) => normalizeSpokenText(af) === norm);
      const row = {
        id: s.id,
        caseLabel: s.caseLabel,
        target: s.target,
        expected: s.expected,
        rawText: text,
        normalized: norm,
        exactMatch: exact,
        languages,
        usage,
        segments: segs,
        latencyMs: ms,
      };
      rows.push(row);
      console.log(
        `  ${s.id.slice(0, 36).padEnd(36)} | exp=${s.expected.padEnd(9)} | exact=${String(exact).padEnd(5)} | ${String(ms).padStart(4)}ms | ${JSON.stringify(text)}${languages ? ` langs=${JSON.stringify(languages)}` : ''}`,
      );
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      const msg = err instanceof Error ? err.message : String(err);
      rows.push({
        id: s.id,
        caseLabel: s.caseLabel,
        target: s.target,
        expected: s.expected,
        error: msg,
        latencyMs: ms,
      });
      console.log(`  ${s.id.slice(0, 36).padEnd(36)} | ERROR (${ms}ms): ${msg}`);
    }
  }
  results[cfg.name] = rows;
}

fs.writeFileSync(OUT_PATH, JSON.stringify(results, null, 2));
console.log(`\nSaved full Round 1 results to ${OUT_PATH}`);

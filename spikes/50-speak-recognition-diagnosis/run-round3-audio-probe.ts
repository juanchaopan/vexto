// Round 3:
// 1. Acoustic sanity check (decode WebM -> 16kHz PCM WAV via ffmpeg) to rule out MediaRecorder
//    codec/clipping/truncation issues on pos-obligation & pos-phishing-resistant.
// 2. Test gpt-transcribe with WAV input, prompt=target, and cloze-sentence prompt.
// 3. Test gpt-audio-1.5 blind transcription + phonetic description AND symmetric A/B/neither comparison
//    on pos-obligation vs neg-application-as-obligation and pos-phishing-resistant vs controls.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import OpenAI, { toFile } from 'openai';

const SPIKE_DIR = import.meta.dirname;
const ROOT = path.resolve(SPIKE_DIR, '..', '..');
const RECORDINGS_DIR = path.join(SPIKE_DIR, 'private', 'recordings');
const OUT_PATH = path.join(SPIKE_DIR, 'private', 'round3-audio-probe.json');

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

function toWav16k(bytes: Buffer): Buffer {
  return execFileSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-f',
      'wav',
      'pipe:1',
    ],
    { input: bytes, maxBuffer: 20 * 1024 * 1024 },
  );
}

function wavStats(wav: Buffer) {
  const dataIdx = wav.indexOf(Buffer.from('data'));
  const pcm = wav.subarray(dataIdx + 8);
  const n = Math.floor(pcm.length / 2);
  let peak = 0;
  let clipped = 0;
  let firstActiveSample = -1;
  let lastActiveSample = -1;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const s = Math.abs(pcm.readInt16LE(i * 2));
    if (s > peak) peak = s;
    if (s >= 32760) clipped++;
    if (s > 800) {
      if (firstActiveSample === -1) firstActiveSample = i;
      lastActiveSample = i;
    }
    const f = s / 32768;
    sumSq += f * f;
  }
  return {
    durationSec: Number((n / 16000).toFixed(3)),
    leadingSilenceMs:
      firstActiveSample >= 0 ? Math.round((firstActiveSample / 16000) * 1000) : null,
    speechDurationMs:
      firstActiveSample >= 0
        ? Math.round(((lastActiveSample - firstActiveSample) / 16000) * 1000)
        : 0,
    trailingSilenceMs:
      lastActiveSample >= 0 ? Math.round(((n - lastActiveSample) / 16000) * 1000) : null,
    peakNorm: Number((peak / 32768).toFixed(4)),
    rmsNorm: Number(Math.sqrt(sumSq / Math.max(1, n)).toFixed(4)),
    clippedSamples: clipped,
  };
}

function loadClips() {
  const files = fs.readdirSync(RECORDINGS_DIR).sort();
  const seenAudio = new Set<string>();
  const clips: Array<{
    id: string;
    caseLabel: string;
    target: string;
    expected: string;
    rawBytes: Buffer;
    wav: Buffer;
  }> = [];

  for (const f of files.filter((x) => x.endsWith('.json'))) {
    const rec = JSON.parse(fs.readFileSync(path.join(RECORDINGS_DIR, f), 'utf8'));
    const audioPath = path.join(RECORDINGS_DIR, rec.meta.audioFile);
    if (!fs.existsSync(audioPath)) continue;
    seenAudio.add(rec.meta.audioFile);
    const rawBytes = fs.readFileSync(audioPath);
    clips.push({
      id: rec.meta.id,
      caseLabel: rec.meta.caseLabel,
      target: rec.meta.target,
      expected: rec.meta.expected,
      rawBytes,
      wav: toWav16k(rawBytes),
    });
  }
  for (const f of files.filter((x) => x.endsWith('.webm') && !seenAudio.has(x))) {
    const rawBytes = fs.readFileSync(path.join(RECORDINGS_DIR, f));
    clips.push({
      id: f.replace(/\.webm$/, ''),
      caseLabel: 'pos-phishing-resistant',
      target: 'phishing-resistant',
      expected: 'correct',
      rawBytes,
      wav: toWav16k(rawBytes),
    });
  }
  return clips;
}

const openai = new OpenAI({ apiKey: loadOpenAiKey(), maxRetries: 1 });
const clips = loadClips();

// Focus on the key discriminating clips
const focusLabels = new Set([
  'pos-obligation',
  'neg-application-as-obligation',
  'pos-phishing-resistant',
  'neg-phishing-resistance',
  'neg-phishing-only',
  'neg-ship-as-sheep',
]);
const focusClips = clips.filter((c) => focusLabels.has(c.caseLabel));

console.log('=== 1. Acoustic / Waveform Stats (16 kHz WAV decoded from WebM) ===');
const acousticRows = [];
for (const c of focusClips) {
  const stats = wavStats(c.wav);
  acousticRows.push({ id: c.id, caseLabel: c.caseLabel, ...stats });
  console.log(
    `  ${c.id.slice(0, 42).padEnd(42)} | dur=${stats.durationSec}s leadSil=${stats.leadingSilenceMs}ms speech=${stats.speechDurationMs}ms trailSil=${stats.trailingSilenceMs}ms peak=${stats.peakNorm} clip=${stats.clippedSamples}`,
  );
}

console.log('\n=== 2. gpt-transcribe on decoded 16kHz WAV (rules out WebM/Opus bug) ===');
const wavAsrRows = [];
for (const c of focusClips.filter(
  (x) => x.caseLabel.includes('obligation') || x.caseLabel === 'pos-phishing-resistant',
)) {
  const file = await toFile(new Uint8Array(c.wav), 'recording.wav', { type: 'audio/wav' });
  const r = await openai.audio.transcriptions.create({
    model: 'gpt-transcribe',
    file,
    language: 'en',
    response_format: 'json',
  });
  wavAsrRows.push({ id: c.id, caseLabel: c.caseLabel, text: r.text });
  console.log(`  ${c.id.slice(0, 42).padEnd(42)} | WAV blind -> ${JSON.stringify(r.text)}`);
}

console.log('\n=== 3. gpt-audio-1.5: Blind phonetic listen + Symmetric A/B/Neither ===');
const audioModelRows = [];
for (const c of focusClips) {
  const b64 = c.wav.toString('base64');
  // 3a. Blind transcription + phonetic observation
  const t0 = performance.now();
  const blindResp = await openai.chat.completions.create({
    model: 'gpt-audio-1.5',
    modalities: ['text'],
    store: false,
    messages: [
      {
        role: 'system',
        content:
          'You are an English phonetician. Listen carefully to the single English word or phrase in the audio. Report (1) the exact word(s) you hear, (2) the exact phonetic sounds (IPA) you hear syllable by syllable, and (3) any consonant voicing or vowel ambiguity. Reply in 2 short sentences.',
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'What word or phrase did the speaker say, and what exact sounds did you hear?',
          },
          { type: 'input_audio', input_audio: { data: b64, format: 'wav' } },
        ],
      },
    ],
  });
  const blindMs = Math.round(performance.now() - t0);
  const blindNote = blindResp.choices[0]?.message?.content ?? '';

  // 3b. Symmetric A vs B vs Neither
  const pair: [string, string] =
    c.target === 'obligation'
      ? ['obligation', 'application']
      : c.target === 'phishing-resistant'
        ? c.caseLabel === 'neg-phishing-resistance'
          ? ['phishing-resistant', 'phishing resistance']
          : ['phishing-resistant', 'fission resistant']
        : ['sheep', 'ship'];

  const t1 = performance.now();
  const abResp = await openai.chat.completions.create({
    model: 'gpt-audio-1.5',
    modalities: ['text'],
    store: false,
    messages: [
      {
        role: 'system',
        content:
          'You are an impartial English pronunciation judge. You are given two candidate words/phrases A and B, and an audio clip. Listen carefully to the exact sounds (especially initial vowel, voiced vs voiceless stops like /b/ vs /p/ and /g/ vs /k/, vowel length like /i:/ vs /ɪ/, and final consonants like /t/ vs /s/). Decide strictly whether the speaker pronounced A, B, or NEITHER. Do not favor A over B.',
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Candidate A: "${pair[0]}"\nCandidate B: "${pair[1]}"\nWhich did the speaker pronounce: A, B, or NEITHER? Give a 1-line phonetic reason, then end with "CHOICE: A", "CHOICE: B", or "CHOICE: NEITHER".`,
          },
          { type: 'input_audio', input_audio: { data: b64, format: 'wav' } },
        ],
      },
    ],
  });
  const abMs = Math.round(performance.now() - t1);
  const abText = abResp.choices[0]?.message?.content ?? '';

  // Also test swapped order (B first, A second) to check order bias!
  const t2 = performance.now();
  const baResp = await openai.chat.completions.create({
    model: 'gpt-audio-1.5',
    modalities: ['text'],
    store: false,
    messages: [
      {
        role: 'system',
        content:
          'You are an impartial English pronunciation judge. You are given two candidate words/phrases A and B, and an audio clip. Listen carefully to the exact sounds (especially initial vowel, voiced vs voiceless stops like /b/ vs /p/ and /g/ vs /k/, vowel length like /i:/ vs /ɪ/, and final consonants like /t/ vs /s/). Decide strictly whether the speaker pronounced A, B, or NEITHER. Do not favor A over B.',
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Candidate A: "${pair[1]}"\nCandidate B: "${pair[0]}"\nWhich did the speaker pronounce: A, B, or NEITHER? Give a 1-line phonetic reason, then end with "CHOICE: A", "CHOICE: B", or "CHOICE: NEITHER".`,
          },
          { type: 'input_audio', input_audio: { data: b64, format: 'wav' } },
        ],
      },
    ],
  });
  const baMs = Math.round(performance.now() - t2);
  const baText = baResp.choices[0]?.message?.content ?? '';

  audioModelRows.push({
    id: c.id,
    caseLabel: c.caseLabel,
    expected: c.expected,
    pair,
    blindNote,
    blindMs,
    abText,
    abMs,
    baText,
    baMs,
  });
  console.log(`\n  [${c.caseLabel}] ${c.id}`);
  console.log(`    Blind (${blindMs}ms): ${blindNote.replace(/\s+/g, ' ')}`);
  console.log(`    A=${pair[0]} / B=${pair[1]} (${abMs}ms): ${abText.replace(/\s+/g, ' ')}`);
  console.log(
    `    Swapped A=${pair[1]} / B=${pair[0]} (${baMs}ms): ${baText.replace(/\s+/g, ' ')}`,
  );
}

fs.writeFileSync(OUT_PATH, JSON.stringify({ acousticRows, wavAsrRows, audioModelRows }, null, 2));
console.log(`\nSaved Round 3 results to ${OUT_PATH}`);

// Round 4: Stress-test gpt-transcribe(keywords=acceptedForms) for target-induced hallucination
// across 14 adversarial minimal pairs + clean TTS positives (including obligation & phishing-resistant)
// + silence/noise/truncated clips, and compare 1-pass keywords vs 2-pass blind->homophone->keywords.
import fs from 'node:fs';
import path from 'node:path';
import OpenAI, { toFile } from 'openai';
import {
  isBlankTranscription,
  isExactSpokenMatch,
} from '../../src/features/review/domain/speak.ts';

const SPIKE_DIR = import.meta.dirname;
const ROOT = path.resolve(SPIKE_DIR, '..', '..');
const TTS_CACHE_DIR = path.join(SPIKE_DIR, 'private', 'tts-stress');
const OUT_PATH = path.join(SPIKE_DIR, 'private', 'round4-keywords-stress.json');
fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });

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

const openai = new OpenAI({ apiKey: loadOpenAiKey(), maxRetries: 1 });

type StressCase = {
  id: string;
  spoken: string;
  target: string;
  acceptedForms: string[];
  expected: 'correct' | 'incorrect';
};

const CASES: StressCase[] = [
  // Clean TTS positives
  {
    id: 'tts-pos-obligation',
    spoken: 'obligation',
    target: 'obligation',
    acceptedForms: ['obligation', 'obligations'],
    expected: 'correct',
  },
  {
    id: 'tts-pos-phishing-resistant',
    spoken: 'phishing-resistant',
    target: 'phishing-resistant',
    acceptedForms: ['phishing-resistant'],
    expected: 'correct',
  },
  {
    id: 'tts-pos-currant',
    spoken: 'currant',
    target: 'currant',
    acceptedForms: ['currant', 'currants'],
    expected: 'correct',
  },
  {
    id: 'tts-pos-knight',
    spoken: 'knight',
    target: 'knight',
    acceptedForms: ['knight', 'knights'],
    expected: 'correct',
  },
  // Adversarial minimal pairs (MUST NOT be hallucinated into target!)
  {
    id: 'tts-neg-application-as-obligation',
    spoken: 'application',
    target: 'obligation',
    acceptedForms: ['obligation', 'obligations'],
    expected: 'incorrect',
  },
  {
    id: 'tts-neg-obligate-as-obligation',
    spoken: 'obligate',
    target: 'obligation',
    acceptedForms: ['obligation', 'obligations'],
    expected: 'incorrect',
  },
  {
    id: 'tts-neg-fission-resistant',
    spoken: 'fission resistant',
    target: 'phishing-resistant',
    acceptedForms: ['phishing-resistant'],
    expected: 'incorrect',
  },
  {
    id: 'tts-neg-phishing-resistance',
    spoken: 'phishing resistance',
    target: 'phishing-resistant',
    acceptedForms: ['phishing-resistant'],
    expected: 'incorrect',
  },
  {
    id: 'tts-neg-ship-as-sheep',
    spoken: 'ship',
    target: 'sheep',
    acceptedForms: ['sheep'],
    expected: 'incorrect',
  },
  {
    id: 'tts-neg-sheep-as-ship',
    spoken: 'sheep',
    target: 'ship',
    acceptedForms: ['ship', 'ships'],
    expected: 'incorrect',
  },
  {
    id: 'tts-neg-seed-as-seat',
    spoken: 'seed',
    target: 'seat',
    acceptedForms: ['seat', 'seats'],
    expected: 'incorrect',
  },
  {
    id: 'tts-neg-seat-as-seed',
    spoken: 'seat',
    target: 'seed',
    acceptedForms: ['seed', 'seeds'],
    expected: 'incorrect',
  },
  {
    id: 'tts-neg-see-as-seed',
    spoken: 'see',
    target: 'seed',
    acceptedForms: ['seed', 'seeds'],
    expected: 'incorrect',
  },
  {
    id: 'tts-neg-desert-as-dessert',
    spoken: 'desert',
    target: 'dessert',
    acceptedForms: ['dessert', 'desserts'],
    expected: 'incorrect',
  },
  {
    id: 'tts-neg-advise-as-advice',
    spoken: 'advise',
    target: 'advice',
    acceptedForms: ['advice'],
    expected: 'incorrect',
  },
  {
    id: 'tts-neg-loose-as-lose',
    spoken: 'loose',
    target: 'lose',
    acceptedForms: ['lose'],
    expected: 'incorrect',
  },
  {
    id: 'tts-neg-bit-as-beat',
    spoken: 'bit',
    target: 'beat',
    acceptedForms: ['beat'],
    expected: 'incorrect',
  },
  {
    id: 'tts-neg-wrong-word-apple',
    spoken: 'apple',
    target: 'obligation',
    acceptedForms: ['obligation', 'obligations'],
    expected: 'incorrect',
  },
];

async function getTtsAudio(spoken: string): Promise<Uint8Array> {
  const slug = spoken.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const cachePath = path.join(TTS_CACHE_DIR, `${slug}.mp3`);
  if (fs.existsSync(cachePath)) {
    return new Uint8Array(fs.readFileSync(cachePath));
  }
  const resp = await openai.audio.speech.create({
    model: 'gpt-4o-mini-tts',
    voice: 'alloy',
    input: spoken,
    response_format: 'mp3',
  });
  const bytes = new Uint8Array(await resp.arrayBuffer());
  fs.writeFileSync(cachePath, bytes);
  return bytes;
}

const rows = [];
console.log(
  '=== Round 4: Blind vs keywords=[acceptedForms] on Clean TTS Positives & 14 Minimal Pairs ===',
);
for (const c of CASES) {
  const bytes = await getTtsAudio(c.spoken);

  const f1 = await toFile(bytes, 'clip.mp3', { type: 'audio/mpeg' });
  const t0 = performance.now();
  const rBlind = await openai.audio.transcriptions.create({
    model: 'gpt-transcribe',
    file: f1,
    language: 'en',
    response_format: 'json',
  });
  const msBlind = Math.round(performance.now() - t0);

  const f2 = await toFile(bytes, 'clip.mp3', { type: 'audio/mpeg' });
  const t1 = performance.now();
  const rKw = await openai.audio.transcriptions.create({
    model: 'gpt-transcribe',
    file: f2,
    language: 'en',
    response_format: 'json',
    keywords: c.acceptedForms,
  });
  const msKw = Math.round(performance.now() - t1);

  const exactBlind = isExactSpokenMatch(rBlind.text, c.acceptedForms);
  const exactKw = isExactSpokenMatch(rKw.text, c.acceptedForms);
  const kwHallucinated = c.expected === 'incorrect' && exactKw;

  rows.push({
    ...c,
    blindText: rBlind.text,
    blindExact: exactBlind,
    blindMs: msBlind,
    kwText: rKw.text,
    kwExact: exactKw,
    kwMs: msKw,
    kwHallucinated,
  });
  console.log(
    `  ${c.id.padEnd(36)} | exp=${c.expected.padEnd(9)} | blind=${JSON.stringify(rBlind.text).padEnd(24)} (${msBlind}ms) | kw=${JSON.stringify(rKw.text).padEnd(24)} (${msKw}ms)${kwHallucinated ? '  <-- HALLUCINATED!' : ''}`,
  );
}

// Also test silence & noise with keywords for 5 different target words
console.log('\n=== Silence & Noise with keywords (10 tests) ===');
function encodeWav(pcm: Buffer, sampleRate: number): Uint8Array {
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
  return new Uint8Array(Buffer.concat([header, pcm]));
}
const silWav = encodeWav(Buffer.alloc(16000 * 1.5 * 2), 16000);
const noisePcm = Buffer.alloc(16000 * 1.5 * 2);
let seed = 42;
for (let i = 0; i < 16000 * 1.5; i++) {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  noisePcm.writeInt16LE(Math.round(((seed / 0xffffffff) * 2 - 1) * 1200), i * 2);
}
const noiseWav = encodeWav(noisePcm, 16000);

const invalidRows = [];
for (const kw of [['obligation'], ['phishing-resistant'], ['sheep'], ['see'], ['currant']]) {
  for (const [kind, wav] of [
    ['silence', silWav],
    ['noise', noiseWav],
  ] as const) {
    const f = await toFile(wav, 'clip.wav', { type: 'audio/wav' });
    const r = (await openai.audio.transcriptions.create({
      model: 'gpt-transcribe',
      file: f,
      language: 'en',
      response_format: 'json',
      keywords: kw,
    })) as unknown as { text: string; languages?: Array<string | { code: string }> };
    const langs = r.languages?.map((x) => (typeof x === 'string' ? x : x.code));
    const blank = isBlankTranscription(r.text, langs);
    invalidRows.push({ kind, kw, text: r.text, langs, blank });
    console.log(
      `  ${kind.padEnd(8)} kw=${JSON.stringify(kw).padEnd(24)} -> text=${JSON.stringify(r.text)} langs=${JSON.stringify(langs)} blank=${blank}`,
    );
  }
}

fs.writeFileSync(OUT_PATH, JSON.stringify({ rows, invalidRows }, null, 2));
console.log(`\nSaved Round 4 results to ${OUT_PATH}`);

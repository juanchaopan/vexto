// Spike #84: does a vocabulary prompt make the transcriber "correct" wrong speech into a target?
// Speaks near-miss phrases (TTS, several voices/accents) while the deck prompt lists the targets,
// and counts how often the transcript exactly matches a target's accepted forms (false accepts).
import fs from 'node:fs';
import path from 'node:path';
import OpenAI, { toFile } from 'openai';
import { isExactSpokenMatch } from '../../src/features/review/domain/speak.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const key = fs
  .readFileSync(path.join(ROOT, '.env.local'), 'utf8')
  .match(/^OPENAI_API_KEY=(.+)$/m)?.[1]
  ?.trim()
  .replace(/^['"]|['"]$/g, '');
const openai = new OpenAI({ apiKey: key, maxRetries: 5 });
const cacheDir = path.join(import.meta.dirname, 'private', 'tts');
fs.mkdirSync(cacheDir, { recursive: true });

const FORMS: Record<string, string[]> = {
  'fall ill': ['fall ill', 'falls ill', 'fell ill', 'fallen ill', 'falling ill'],
  'land-scarce cities': ['land-scarce cities', 'land-scarce city'],
  'attain goals': [
    'attain goals',
    'attains goals',
    'attained goals',
    'attaining goals',
    'attain a goal',
    'attain their goals',
  ],
  'take advantage of': [
    'take advantage of',
    'takes advantage of',
    'took advantage of',
    'taking advantage of',
    'taken advantage of',
  ],
  'give rise to': [
    'give rise to',
    'gives rise to',
    'gave rise to',
    'giving rise to',
    'given rise to',
  ],
  'reach consensus': [
    'reach consensus',
    'reaches consensus',
    'reached consensus',
    'reaching consensus',
  ],
  ubiquitous: ['ubiquitous'],
};
const DECK =
  'Vocabulary: ' +
  [
    ...Object.keys(FORMS),
    'obligation',
    'phishing-resistant',
    'currant',
    'knight',
    'scarce',
    'mitigate',
    'subsidy',
    'tenant',
    'quota',
    'pledge',
    'ration',
    'soar',
    'plummet',
    'curb',
    'surge',
    'allocate',
    'deplete',
    'sustain',
    'cope with',
    'drawback',
  ].join(', ') +
  '.';
// [spoken, the target it is a near miss of]
const NEGATIVES: [string, string][] = [
  ['fall in', 'fall ill'],
  ['fall all', 'fall ill'],
  ['feel ill', 'fall ill'],
  ['land cities', 'land-scarce cities'],
  ['land-rich cities', 'land-scarce cities'],
  ['landscape cities', 'land-scarce cities'],
  ['attend goals', 'attain goals'],
  ['obtain goals', 'attain goals'],
  ['attain gold', 'attain goals'],
  ['take advantage', 'take advantage of'],
  ['give rise', 'give rise to'],
  ['reach a conclusion', 'reach consensus'],
  ['reach conscience', 'reach consensus'],
  ['ubiquity', 'ubiquitous'],
];
const POSITIVES: [string, string][] = Object.keys(FORMS).map((t) => [t, t]);
const STYLES: Record<string, string | undefined> = {
  clean: undefined,
  mandarin:
    'Speak with a noticeable Mandarin Chinese accent, as an intermediate English learner would.',
  fast: 'Speak quickly and casually, slurring words together.',
};
const VOICES = ['alloy|clean', 'onyx|mandarin', 'fable|mandarin', 'echo|fast'];
const VARIANTS: { label: string; model: string; prompt?: string }[] = [
  { label: 'gpt-transcribe (prod)', model: 'gpt-transcribe' },
  { label: 'gpt-transcribe + deck', model: 'gpt-transcribe', prompt: DECK },
  { label: 'gpt-4o-transcribe + deck', model: 'gpt-4o-transcribe', prompt: DECK },
  { label: 'whisper-1 + deck', model: 'whisper-1', prompt: DECK },
];

async function tts(text: string, voiceStyle: string): Promise<Buffer> {
  const [voice, style] = voiceStyle.split('|');
  const file = path.join(cacheDir, `${text.replace(/[^a-z0-9]+/gi, '_')}__${voice}_${style}.mp3`);
  if (fs.existsSync(file)) return fs.readFileSync(file);
  const res = await openai.audio.speech.create({
    model: 'gpt-4o-mini-tts',
    voice,
    input: text,
    instructions: STYLES[style],
    response_format: 'mp3',
  } as never);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(file, buf);
  return buf;
}

const stats: Record<string, { posOk: number; posN: number; negAccepted: number; negN: number }> =
  {};
for (const v of VARIANTS) stats[v.label] = { posOk: 0, posN: 0, negAccepted: 0, negN: 0 };
const rows: unknown[] = [];

const jobs = [
  ...POSITIVES.map(([s, t]) => ({ s, t, positive: true })),
  ...NEGATIVES.map(([s, t]) => ({ s, t, positive: false })),
];
for (const job of jobs) {
  for (const voice of VOICES) {
    const audio = await tts(job.s, voice);
    for (const v of VARIANTS) {
      const r = (await openai.audio.transcriptions.create(
        {
          model: v.model,
          file: await toFile(audio, 'recording.mp3', { type: 'audio/mpeg' }),
          language: 'en',
          response_format: 'json',
          ...(v.prompt ? { prompt: v.prompt } : {}),
        } as never,
        { timeout: 30000 },
      )) as unknown as { text: string };
      const hit = isExactSpokenMatch(r.text, FORMS[job.t]);
      const st = stats[v.label];
      if (job.positive) {
        st.posN++;
        if (hit) st.posOk++;
      } else {
        st.negN++;
        if (hit) st.negAccepted++;
      }
      rows.push({
        spoken: job.s,
        target: job.t,
        positive: job.positive,
        voice,
        variant: v.label,
        heard: r.text,
        exactMatch: hit,
      });
      if (!job.positive && hit)
        console.log(`FALSE ACCEPT [${v.label}] said "${job.s}" (${voice}) -> "${r.text}"`);
    }
  }
}
fs.writeFileSync(
  path.join(import.meta.dirname, 'private', 'negatives.json'),
  JSON.stringify(rows, null, 2),
);
console.table(stats);

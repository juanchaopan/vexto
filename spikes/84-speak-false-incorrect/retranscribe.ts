// Spike #84: re-transcribe saved real recordings with other models / options to see where the
// recognition error comes from. Usage: node retranscribe.ts <substring of recording id>
import fs from 'node:fs';
import path from 'node:path';
import OpenAI, { toFile } from 'openai';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const key = fs
  .readFileSync(path.join(ROOT, '.env.local'), 'utf8')
  .match(/^OPENAI_API_KEY=(.+)$/m)?.[1]
  ?.trim()
  .replace(/^['"]|['"]$/g, '');
const openai = new OpenAI({ apiKey: key, maxRetries: 4 });
const dir = path.join(import.meta.dirname, 'private', 'recordings');
const filter = process.argv[2] ?? '';
const variants: { label: string; model: string; extra?: Record<string, unknown> }[] = [
  { label: 'gpt-transcribe (prod)', model: 'gpt-transcribe' },
  { label: 'gpt-4o-transcribe', model: 'gpt-4o-transcribe' },
  { label: 'gpt-4o-mini-transcribe', model: 'gpt-4o-mini-transcribe' },
  { label: 'whisper-1', model: 'whisper-1' },
  {
    label: 'whisper-1 + generic prompt',
    model: 'whisper-1',
    extra: { prompt: 'A learner says a short English word or phrase.' },
  },
];
for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.webm') && n.includes(filter))) {
  const audio = fs.readFileSync(path.join(dir, f));
  console.log(`# ${f} (${audio.length}B)`);
  for (const v of variants) {
    try {
      const r = (await openai.audio.transcriptions.create(
        {
          model: v.model,
          file: await toFile(audio, 'recording.webm', { type: 'audio/webm' }),
          language: 'en',
          response_format: 'json',
          ...v.extra,
        } as never,
        { timeout: 30000 },
      )) as unknown as { text: string };
      console.log(`  ${v.label.padEnd(28)} ${JSON.stringify(r.text)}`);
    } catch (e) {
      console.log(`  ${v.label.padEnd(28)} ERROR ${(e as Error).message.slice(0, 80)}`);
    }
  }
}

// Read-only diagnostic script for Issue #78:
// 1. Measures leading/trailing silence in real Supertonic-3 word & example MP3s from staging S3.
// 2. Uses Playwright (Chromium + WebKit) to measure exact HTMLAudioElement playback startup
//    timings and HTTP Range request waterfalls against real Neon S3 presigned URLs.
// Never writes to any database or bucket and never prints credentials or raw presigned URLs.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium, webkit, type BrowserType } from '@playwright/test';
import { sql } from 'drizzle-orm';
import {
  normalizeSpeechText,
  SPEECH_TEXT_MAX_LENGTH,
  speechCacheKey,
} from '../../src/features/audio/index.ts';
import { speechConfig, speechVersionOf } from '../../src/lib/config/speech-config.ts';
import { createDatabase } from '../../src/lib/db/client.ts';
import { createObjectUrls } from '../../src/lib/storage/presigned-url.ts';
import { fetchNeonDatabaseUrl, readNeonTargetsFile } from '../../scripts/lib/local-import-cli.ts';
import {
  neonTarget,
  parseStorageCredentials,
  parseStorageTokenId,
  storageCredentialRevealArgs,
  storageCredentialsListArgs,
} from '../../scripts/lib/neon-targets.ts';
import { pnpmSecretOutput, repoRoot } from '../../scripts/lib/node-tools.ts';

const NEON_CLI_VERSION = process.env.NEON_CLI_VERSION ?? '9.9.3';
const targetsFile = path.join(repoRoot, 'scripts', 'neon-targets.json');

type SampleAudio = {
  kind: 'word' | 'example';
  objectKey: string;
  byteSize: number;
  durationMs: number;
  url: string;
};

function analyzePcmEnvelope(mp3Bytes: Buffer, sampleRate = 24000) {
  // Decode MP3 to 16-bit signed mono PCM via ffmpeg on stdin/stdout (no temp files).
  const pcm = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', 'pipe:1'],
    { input: mp3Bytes, maxBuffer: 32 * 1024 * 1024 },
  );
  const sampleCount = Math.floor(pcm.byteLength / 2);
  const totalMs = Math.round((sampleCount / sampleRate) * 1000);
  // 10 ms windows for RMS envelope
  const winSamples = Math.floor(sampleRate * 0.01);
  const threshold = 0.01; // -40 dBFS
  let firstActiveWin = -1;
  let lastActiveWin = -1;
  const totalWins = Math.floor(sampleCount / winSamples);
  for (let w = 0; w < totalWins; w += 1) {
    let sumSq = 0;
    const base = w * winSamples;
    for (let i = 0; i < winSamples; i += 1) {
      const val = pcm.readInt16LE((base + i) * 2) / 32768;
      sumSq += val * val;
    }
    const rms = Math.sqrt(sumSq / winSamples);
    if (rms >= threshold) {
      if (firstActiveWin === -1) {
        firstActiveWin = w;
      }
      lastActiveWin = w;
    }
  }
  const leadingSilenceMs = firstActiveWin === -1 ? totalMs : firstActiveWin * 10;
  const speechEndMs = lastActiveWin === -1 ? 0 : (lastActiveWin + 1) * 10;
  const trailingSilenceMs = Math.max(0, totalMs - speechEndMs);
  const activeSpeechMs = Math.max(0, speechEndMs - leadingSilenceMs);
  return { totalMs, leadingSilenceMs, activeSpeechMs, trailingSilenceMs };
}

async function benchmarkBrowser(
  browserName: 'chromium' | 'webkit',
  browserType: BrowserType,
  samples: { word1: SampleAudio; word2: SampleAudio; example1: SampleAudio; example2: SampleAudio },
) {
  const browser = await browserType.launch({
    headless: true,
    args: browserName === 'chromium' ? ['--autoplay-policy=no-user-gesture-required'] : [],
  });
  const context = await browser.newContext();
  const page = await context.newPage();

  // Track every network request to Neon S3 without logging presigned query strings
  const netLog: Array<{
    phase: string;
    method: string;
    range: string | null;
    status: number;
    cacheControl: string | null;
    contentRange: string | null;
    contentLength: string | null;
    dnsMs: number;
    tcpMs: number;
    tlsMs: number;
    ttfbMs: number;
    totalMs: number;
  }> = [];

  let currentPhase = 'init';
  page.on('requestfinished', async (req) => {
    if (!req.url().includes('.storage.')) {
      return;
    }
    const res = await req.response();
    const t = req.timing();
    const range = req.headers()['range'] ?? null;
    netLog.push({
      phase: currentPhase,
      method: req.method(),
      range,
      status: res ? res.status() : -1,
      cacheControl: res ? await res.headerValue('cache-control') : null,
      contentRange: res ? await res.headerValue('content-range') : null,
      contentLength: res ? await res.headerValue('content-length') : null,
      dnsMs:
        t.domainLookupEnd >= 0 && t.domainLookupStart >= 0
          ? Math.round(t.domainLookupEnd - t.domainLookupStart)
          : -1,
      tcpMs:
        t.connectEnd >= 0 && t.connectStart >= 0 ? Math.round(t.connectEnd - t.connectStart) : -1,
      tlsMs:
        t.secureConnectionStart >= 0 && t.connectEnd >= 0
          ? Math.round(t.connectEnd - t.secureConnectionStart)
          : -1,
      ttfbMs:
        t.responseStart >= 0 && t.requestStart >= 0
          ? Math.round(t.responseStart - t.requestStart)
          : -1,
      totalMs:
        t.responseEnd >= 0 && t.requestStart >= 0 ? Math.round(t.responseEnd - t.requestStart) : -1,
    });
  });

  // Load a minimal local page via setContent (HTTPS origin not required for presigned S3 GET)
  await page.setContent('<!doctype html><html><body><button id="go">go</button></body></html>');

  // Install a singleton Audio element exactly like src/lib/ui/speech-audio.ts
  await page.evaluate(() => {
    const audio = new Audio();
    (window as unknown as Record<string, unknown>).__audio = audio;
  });

  async function playUrl(phase: string, url: string, waitForEnded = false) {
    currentPhase = phase;
    return page.evaluate(
      async ({ targetUrl, waitEnd }) => {
        const audio = (window as unknown as Record<string, HTMLAudioElement>).__audio;
        const marks: Record<string, number> = {};
        const t0 = performance.now();
        const events = [
          'loadstart',
          'loadedmetadata',
          'loadeddata',
          'canplay',
          'canplaythrough',
          'playing',
          'ended',
          'error',
        ];
        const handlers = new Map<string, () => void>();
        let resolvePlaying!: () => void;
        let resolveEnded!: () => void;
        const playingP = new Promise<void>((r) => {
          resolvePlaying = r;
        });
        const endedP = new Promise<void>((r) => {
          resolveEnded = r;
        });
        for (const ev of events) {
          const fn = () => {
            if (marks[ev] === undefined) {
              marks[ev] = Math.round(performance.now() - t0);
            }
            if (ev === 'playing' || ev === 'error') {
              resolvePlaying();
            }
            if (ev === 'ended' || ev === 'error') {
              resolveEnded();
            }
          };
          handlers.set(ev, fn);
          audio.addEventListener(ev, fn);
        }

        let playErr: string | null = null;
        try {
          audio.src = targetUrl;
          await audio.play();
          marks.playResolved = Math.round(performance.now() - t0);
          await Promise.race([playingP, new Promise((r) => setTimeout(r, 5000))]);
          if (waitEnd) {
            await Promise.race([endedP, new Promise((r) => setTimeout(r, 15000))]);
          } else {
            audio.pause();
          }
        } catch (err) {
          playErr = err instanceof Error ? err.message : String(err);
        } finally {
          for (const [ev, fn] of handlers) {
            audio.removeEventListener(ev, fn);
          }
        }
        return {
          playErr,
          duration: Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : null,
          marks,
        };
      },
      { targetUrl: url, waitEnd: waitForEnded },
    );
  }

  // Trigger user gesture click for WebKit audio unlock (mirrors unlockSpeechAudio)
  await page.click('#go');
  await page.evaluate(() => {
    const audio = (window as unknown as Record<string, HTMLAudioElement>).__audio;
    audio.play().catch(() => undefined);
    audio.pause();
  });

  const results = [];
  results.push({
    phase: '1-cold-word1',
    ...(await playUrl('1-cold-word1', samples.word1.url, true)),
  });
  results.push({
    phase: '2-warm-example1',
    ...(await playUrl('2-warm-example1', samples.example1.url, false)),
  });
  results.push({
    phase: '3-warm-word2',
    ...(await playUrl('3-warm-word2', samples.word2.url, false)),
  });
  results.push({
    phase: '4-replay-word1-same-url',
    ...(await playUrl('4-replay-word1-same-url', samples.word1.url, false)),
  });

  // Also test Blob URL pre-fetch (simulating prefetching into memory before play)
  currentPhase = '5-blob-fetch-word2';
  const blobRes = await page.evaluate(async (targetUrl) => {
    const audio = (window as unknown as Record<string, HTMLAudioElement>).__audio;
    const tFetch0 = performance.now();
    const resp = await fetch(targetUrl);
    const blob = await resp.blob();
    const fetchMs = Math.round(performance.now() - tFetch0);
    const blobUrl = URL.createObjectURL(blob);

    const tPlay0 = performance.now();
    let playingMs = -1;
    let playResolvedMs = -1;
    let playErr: string | null = null;
    const pPlaying = new Promise<void>((resolve) => {
      const fn = () => {
        playingMs = Math.round(performance.now() - tPlay0);
        audio.removeEventListener('playing', fn);
        resolve();
      };
      audio.addEventListener('playing', fn);
    });
    try {
      audio.src = blobUrl;
      await audio.play();
      playResolvedMs = Math.round(performance.now() - tPlay0);
      await Promise.race([pPlaying, new Promise((r) => setTimeout(r, 3000))]);
      audio.pause();
    } catch (err) {
      playErr = err instanceof Error ? err.message : String(err);
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
    return { fetchMs, playResolvedMs, playingMs, playErr };
  }, samples.example2.url);

  await browser.close();

  console.log(`\n=== Browser Benchmark: ${browserName.toUpperCase()} ===`);
  console.table(
    results.map((r) => ({
      phase: r.phase,
      playErr: r.playErr,
      durationMs: r.duration,
      loadstart: r.marks.loadstart ?? null,
      loadedmetadata: r.marks.loadedmetadata ?? null,
      loadeddata: r.marks.loadeddata ?? null,
      canplay: r.marks.canplay ?? null,
      playResolved: r.marks.playResolved ?? null,
      playing: r.marks.playing ?? null,
      ended: r.marks.ended ?? null,
    })),
  );
  console.log('Blob prefetch benchmark (example2):', blobRes);
  console.log('S3 Network Requests observed:');
  console.table(netLog);
}

async function main() {
  const targets = readNeonTargetsFile(targetsFile, (msg) => new Error(msg));
  const target = neonTarget(targets, 'staging');
  if (!target.storage) {
    throw new Error('staging storage config missing');
  }

  const connectionString = await fetchNeonDatabaseUrl(
    NEON_CLI_VERSION,
    target,
    'staging',
    (msg) => new Error(msg),
  );
  const listStdout = await pnpmSecretOutput(storageCredentialsListArgs(NEON_CLI_VERSION, target));
  const tokenId = parseStorageTokenId(listStdout, target.storage.credentialName);
  const revealStdout = await pnpmSecretOutput(
    storageCredentialRevealArgs(NEON_CLI_VERSION, target, tokenId),
  );
  const settings = parseStorageCredentials(revealStdout, target.storage);
  const urls = createObjectUrls(settings);

  const { database, client } = createDatabase(connectionString, {
    max: 1,
    applicationName: 'vexto-spike-78-audio-analysis',
  });

  try {
    const version = speechVersionOf(speechConfig);
    const { wordSamples, exampleSamples } = await database.transaction(
      async (tx) => {
        const words = Array.from(
          await tx.execute(sql`SELECT lemma FROM vocabulary_cards ORDER BY id LIMIT 15`),
        ) as Array<{ lemma: string }>;
        const examples = Array.from(
          await tx.execute(sql`SELECT text FROM vocabulary_examples ORDER BY id LIMIT 15`),
        ) as Array<{ text: string }>;

        const wordKeys = words
          .map((w) => normalizeSpeechText(w.lemma))
          .filter((t) => t.length > 0 && t.length <= SPEECH_TEXT_MAX_LENGTH)
          .map((t) => speechCacheKey(t, version));

        const exKeys = examples
          .map((e) => normalizeSpeechText(e.text))
          .filter((t) => t.length > 0 && t.length <= SPEECH_TEXT_MAX_LENGTH)
          .map((t) => speechCacheKey(t, version));

        const allKeys = [...new Set([...wordKeys, ...exKeys])];
        const rows = Array.from(
          await tx.execute(sql`
            SELECT cache_key, object_key, byte_size, duration_ms
            FROM audio_assets
            WHERE state = 'ready' AND cache_key IN (${sql.join(
              allKeys.map((k) => sql`${k}`),
              sql`, `,
            )})
          `),
        ) as Array<{
          cache_key: string;
          object_key: string;
          byte_size: number;
          duration_ms: number;
        }>;

        const byKey = new Map(rows.map((r) => [r.cache_key, r]));
        const ws: Array<{ objectKey: string; byteSize: number; durationMs: number }> = [];
        const es: Array<{ objectKey: string; byteSize: number; durationMs: number }> = [];
        for (const k of wordKeys) {
          const r = byKey.get(k);
          if (r && ws.length < 10) {
            ws.push({
              objectKey: r.object_key,
              byteSize: Number(r.byte_size),
              durationMs: Number(r.duration_ms),
            });
          }
        }
        for (const k of exKeys) {
          const r = byKey.get(k);
          if (r && es.length < 10) {
            es.push({
              objectKey: r.object_key,
              byteSize: Number(r.byte_size),
              durationMs: Number(r.duration_ms),
            });
          }
        }
        return { wordSamples: ws, exampleSamples: es };
      },
      { accessMode: 'read only' },
    );

    console.log('\n=== Supertonic-3 MP3 Silence Envelope Analysis (10 words + 10 examples) ===');
    const signedWords: SampleAudio[] = [];
    const signedExamples: SampleAudio[] = [];
    const envelopeRows: Array<{
      sample: string;
      bytes: number;
      dbDurationMs: number;
      totalMs: number;
      leadingSilenceMs: number;
      activeSpeechMs: number;
      trailingSilenceMs: number;
    }> = [];

    for (let i = 0; i < wordSamples.length; i += 1) {
      const s = wordSamples[i];
      const url = await urls.getUrl(s.objectKey, 600);
      signedWords.push({ kind: 'word', ...s, url });
      const res = await fetch(url);
      const buf = Buffer.from(await res.arrayBuffer());
      const env = analyzePcmEnvelope(buf);
      envelopeRows.push({
        sample: `word-${i + 1}`,
        bytes: s.byteSize,
        dbDurationMs: s.durationMs,
        ...env,
      });
    }
    for (let i = 0; i < exampleSamples.length; i += 1) {
      const s = exampleSamples[i];
      const url = await urls.getUrl(s.objectKey, 600);
      signedExamples.push({ kind: 'example', ...s, url });
      const res = await fetch(url);
      const buf = Buffer.from(await res.arrayBuffer());
      const env = analyzePcmEnvelope(buf);
      envelopeRows.push({
        sample: `example-${i + 1}`,
        bytes: s.byteSize,
        dbDurationMs: s.durationMs,
        ...env,
      });
    }
    console.table(envelopeRows);

    const summarize = (kind: string, prefix: string) => {
      const subset = envelopeRows.filter((r) => r.sample.startsWith(prefix));
      const avg = (fn: (r: (typeof subset)[number]) => number) =>
        Math.round(subset.reduce((acc, r) => acc + fn(r), 0) / subset.length);
      return {
        kind,
        count: subset.length,
        avgTotalMs: avg((r) => r.totalMs),
        avgLeadingSilenceMs: avg((r) => r.leadingSilenceMs),
        avgActiveSpeechMs: avg((r) => r.activeSpeechMs),
        avgTrailingSilenceMs: avg((r) => r.trailingSilenceMs),
      };
    };
    console.table([summarize('words', 'word-'), summarize('examples', 'example-')]);

    const browserSamples = {
      word1: signedWords[0],
      word2: signedWords[1],
      example1: signedExamples[0],
      example2: signedExamples[1],
    };

    const t0 = performance.now();
    await benchmarkBrowser('chromium', chromium, browserSamples);
    await benchmarkBrowser('webkit', webkit, browserSamples);
    console.log(`\nBrowser benchmarks finished in ${Math.round(performance.now() - t0)} ms.`);
  } finally {
    await client.end({ timeout: 5 }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error('Benchmark failed:', err instanceof Error ? err.message : 'unknown error');
  process.exit(1);
});

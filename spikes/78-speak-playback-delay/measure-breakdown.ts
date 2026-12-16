// Read-only diagnostic script for Issue #78:
// 1. Measures individual DB query timings inside POST /api/media/playback (3 sequential queries
//    vs 1 combined query) against staging Neon DB (read-only).
// 2. Measures live Vercel edge + Clerk middleware RTT to vexto-staging.vercel.app.
// 3. Compares HTMLAudioElement (local HTTP vs Neon S3) vs Web Audio API (fetch + decodeAudioData)
//    in both Chromium and WebKit to isolate network vs browser media pipeline overhead.
// 4. Measures MediaRecorder stop + track teardown + audioSession switch latency in Chromium & WebKit.
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium, webkit, type BrowserType } from '@playwright/test';
import { sql } from 'drizzle-orm';
import { normalizeSpeechText, speechCacheKey } from '../../src/features/audio/index.ts';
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

async function measureVercelRtt() {
  console.log('\n=== 1. Live Vercel Staging Edge + Middleware RTT (from local machine) ===');
  const results = [];
  for (let i = 1; i <= 5; i += 1) {
    const t0 = performance.now();
    const res = await fetch('https://vexto-staging.vercel.app/api/media/playback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    await res.text();
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    results.push({
      run: i,
      endpoint: 'POST /api/media/playback (unauth middleware)',
      status: res.status,
      totalMs: ms,
      vercelId: res.headers.get('x-vercel-id'),
    });
  }
  for (let i = 1; i <= 3; i += 1) {
    const t0 = performance.now();
    const res = await fetch('https://vexto-staging.vercel.app/api/health');
    await res.text();
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    results.push({
      run: i,
      endpoint: 'GET /api/health (node function, no Clerk)',
      status: res.status,
      totalMs: ms,
      vercelId: res.headers.get('x-vercel-id'),
    });
  }
  console.table(results);
}

async function startLocalMp3Server(
  mp3Buffer: Buffer,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const range = req.headers.range;
    const total = mp3Buffer.byteLength;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
      const chunk = mp3Buffer.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': String(chunk.byteLength),
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(chunk);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Content-Length': String(total),
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(mp3Buffer);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/sample.mp3`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function runBrowserComparison(
  name: 'chromium' | 'webkit',
  browserType: BrowserType,
  localUrl: string,
  s3Url1: string,
  s3Url2: string,
) {
  const browser = await browserType.launch({
    headless: true,
    args:
      name === 'chromium'
        ? [
            '--autoplay-policy=no-user-gesture-required',
            '--use-fake-ui-for-media-stream',
            '--use-fake-device-for-media-stream',
          ]
        : [],
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.setContent('<!doctype html><html><body><button id="go">go</button></body></html>');
  await page.click('#go');

  const res = await page.evaluate(
    async ({ localMp3, s3Mp3A, s3Mp3B }) => {
      const audio = new Audio();
      audio.play().catch(() => undefined);
      audio.pause();

      async function benchAudioElement(url: string) {
        const t0 = performance.now();
        let playingMs = -1;
        let metaMs = -1;
        let err: string | null = null;
        const pPlaying = new Promise<void>((resolve) => {
          const onMeta = () => {
            if (metaMs === -1) metaMs = Math.round(performance.now() - t0);
          };
          const onPlaying = () => {
            playingMs = Math.round(performance.now() - t0);
            cleanup();
            resolve();
          };
          const onErr = () => {
            err = 'element-error';
            cleanup();
            resolve();
          };
          const cleanup = () => {
            audio.removeEventListener('loadedmetadata', onMeta);
            audio.removeEventListener('playing', onPlaying);
            audio.removeEventListener('error', onErr);
          };
          audio.addEventListener('loadedmetadata', onMeta);
          audio.addEventListener('playing', onPlaying);
          audio.addEventListener('error', onErr);
        });
        try {
          audio.src = url;
          await audio.play();
          await Promise.race([pPlaying, new Promise((r) => setTimeout(r, 4000))]);
          audio.pause();
        } catch (e) {
          err = e instanceof Error ? e.message : String(e);
        }
        return { metaMs, playingMs, err };
      }

      async function benchWebAudio(url: string) {
        try {
          const t0 = performance.now();
          const resp = await fetch(url);
          const ab = await resp.arrayBuffer();
          const fetchMs = Math.round(performance.now() - t0);
          const ctx = new AudioContext();
          const tDecode0 = performance.now();
          const decoded = await ctx.decodeAudioData(ab.slice(0));
          const decodeMs = Math.round(performance.now() - tDecode0);
          const tStart0 = performance.now();
          const src = ctx.createBufferSource();
          src.buffer = decoded;
          src.connect(ctx.destination);
          src.start(0);
          const startMs = Math.round(performance.now() - tStart0);
          src.stop();
          await ctx.close();
          return {
            fetchMs,
            decodeMs,
            startMs,
            totalMs: fetchMs + decodeMs + startMs,
            decodedDurMs: Math.round(decoded.duration * 1000),
            err: null,
          };
        } catch (e) {
          return {
            fetchMs: -1,
            decodeMs: -1,
            startMs: -1,
            totalMs: -1,
            decodedDurMs: -1,
            err: e instanceof Error ? e.message : String(e),
          };
        }
      }

      const local1 = await benchAudioElement(localMp3);
      const local2 = await benchAudioElement(localMp3);
      const s3Direct1 = await benchAudioElement(s3Mp3A);
      const s3Direct2 = await benchAudioElement(s3Mp3B);

      // Test preloading S3 MP3 into an Audio element (no CORS required!) before calling play()
      const preAudio = new Audio();
      preAudio.preload = 'auto';
      const tPre0 = performance.now();
      const preReady = new Promise<number>((resolve) => {
        const done = () => resolve(Math.round(performance.now() - tPre0));
        preAudio.addEventListener('canplaythrough', done, { once: true });
        preAudio.addEventListener('canplay', done, { once: true });
        preAudio.addEventListener('error', () => resolve(-1), { once: true });
        setTimeout(() => resolve(-2), 4000);
      });
      preAudio.src = s3Mp3B;
      preAudio.load();
      const preloadReadyMs = await preReady;
      const tPrePlay0 = performance.now();
      let prePlayingMs = -1;
      let preErr: string | null = null;
      const pPrePlaying = new Promise<void>((resolve) => {
        preAudio.addEventListener(
          'playing',
          () => {
            prePlayingMs = Math.round(performance.now() - tPrePlay0);
            resolve();
          },
          { once: true },
        );
      });
      try {
        await preAudio.play();
        await Promise.race([pPrePlaying, new Promise((r) => setTimeout(r, 3000))]);
        preAudio.pause();
      } catch (e) {
        preErr = e instanceof Error ? e.message : String(e);
      }
      const s3Preloaded = { metaMs: preloadReadyMs, playingMs: prePlayingMs, err: preErr };

      const webAudioLocal = await benchWebAudio(localMp3);
      const webAudioS3 = await benchWebAudio(s3Mp3B);

      // Measure MediaRecorder teardown if supported (Chromium fake mic)
      let micTeardown: Record<string, unknown> = { supported: false };
      if (navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined') {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          const rec = new MediaRecorder(stream);
          rec.start();
          await new Promise((r) => setTimeout(r, 350));
          const tStop0 = performance.now();
          await new Promise<void>((resolve) => {
            rec.addEventListener('stop', () => resolve(), { once: true });
            rec.stop();
          });
          const recorderStopMs = Math.round(performance.now() - tStop0);
          const tTrack0 = performance.now();
          for (const tr of stream.getTracks()) tr.stop();
          const trackStopMs = Math.round(performance.now() - tTrack0);
          micTeardown = { supported: true, recorderStopMs, trackStopMs };
        } catch (e) {
          micTeardown = { supported: false, error: e instanceof Error ? e.message : String(e) };
        }
      }

      return {
        local1,
        local2,
        s3Direct1,
        s3Direct2,
        s3Preloaded,
        webAudioLocal,
        webAudioS3,
        micTeardown,
      };
    },
    { localMp3: localUrl, s3Mp3A: s3Url1, s3Mp3B: s3Url2 },
  );

  await browser.close();
  console.log(`\n=== 3. Browser Pipeline Comparison: ${name.toUpperCase()} ===`);
  console.table([
    { test: 'HTMLAudioElement: local 127.0.0.1 (1st)', ...res.local1 },
    { test: 'HTMLAudioElement: local 127.0.0.1 (2nd)', ...res.local2 },
    { test: 'HTMLAudioElement: Neon S3 (1st)', ...res.s3Direct1 },
    { test: 'HTMLAudioElement: Neon S3 (2nd)', ...res.s3Direct2 },
    { test: 'HTMLAudioElement: Neon S3 PRELOADED (metaMs=preloadTime)', ...res.s3Preloaded },
  ]);
  console.table([
    { test: 'WebAudio (fetch+decode+start): local 127.0.0.1', ...res.webAudioLocal },
    { test: 'WebAudio (fetch+decode+start): Neon S3', ...res.webAudioS3 },
  ]);
  console.log('Mic teardown:', res.micTeardown);
}

async function main() {
  await measureVercelRtt();

  const targets = readNeonTargetsFile(targetsFile, (msg) => new Error(msg));
  const target = neonTarget(targets, 'staging');
  if (!target.storage) throw new Error('missing staging storage');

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
    applicationName: 'vexto-spike-78-breakdown',
  });

  try {
    const version = speechVersionOf(speechConfig);
    console.log(
      '\n=== 2. DB Query Breakdown inside POST /api/media/playback (from local machine -> Neon us-east-2) ===',
    );
    // Pick one real card ID & owner ID (never printed)
    const sampleCard = await database.transaction(
      async (tx) => {
        const rows = Array.from(
          await tx.execute(sql`
            SELECT c.id AS card_id, c.owner_id, c.lemma, m.clerk_user_id, e.text AS ex_text
            FROM vocabulary_cards c
            JOIN members m ON m.id = c.owner_id AND m.status = 'active'
            JOIN vocabulary_examples e ON e.card_id = c.id AND e.position = 0
            LIMIT 1
          `),
        ) as Array<{
          card_id: string;
          owner_id: string;
          lemma: string;
          clerk_user_id: string;
          ex_text: string;
        }>;
        return rows[0];
      },
      { accessMode: 'read only' },
    );
    if (!sampleCard) throw new Error('No sample card found');

    const wordCacheKey = speechCacheKey(normalizeSpeechText(sampleCard.lemma), version);
    const exCacheKey = speechCacheKey(normalizeSpeechText(sampleCard.ex_text), version);

    const dbTimings = [];
    let wordObjectKey = '';
    let exObjectKey = '';
    for (let run = 1; run <= 5; run += 1) {
      const t0 = performance.now();
      await database.execute(
        sql`SELECT id, status, terms_version FROM members WHERE clerk_user_id = ${sampleCard.clerk_user_id} AND status = 'active'`,
      );
      const q1 = performance.now() - t0;

      const t1 = performance.now();
      await database.execute(
        sql`SELECT lemma FROM vocabulary_cards WHERE id = ${sampleCard.card_id} AND owner_id = ${sampleCard.owner_id}`,
      );
      const q2 = performance.now() - t1;

      const t2 = performance.now();
      const aRows = Array.from(
        await database.execute(
          sql`SELECT id, object_key, state, byte_size, duration_ms FROM audio_assets WHERE cache_key = ${wordCacheKey} AND state <> 'retiring'`,
        ),
      ) as Array<{ object_key: string }>;
      const q3 = performance.now() - t2;
      wordObjectKey = aRows[0].object_key;

      const t3 = performance.now();
      await urls.getUrl(wordObjectKey, 600);
      const signMs = performance.now() - t3;

      dbTimings.push({
        run,
        q1_memberMs: Math.round(q1 * 10) / 10,
        q2_cardMs: Math.round(q2 * 10) / 10,
        q3_audioMs: Math.round(q3 * 10) / 10,
        signMs: Math.round(signMs * 10) / 10,
        total3QueriesPlusSignMs: Math.round((q1 + q2 + q3 + signMs) * 10) / 10,
      });
    }
    console.table(dbTimings);

    const exRows = Array.from(
      await database.execute(
        sql`SELECT object_key FROM audio_assets WHERE cache_key = ${exCacheKey} AND state <> 'retiring'`,
      ),
    ) as Array<{ object_key: string }>;
    exObjectKey = exRows[0].object_key;

    const s3UrlWord = await urls.getUrl(wordObjectKey, 600);
    const s3UrlEx = await urls.getUrl(exObjectKey, 600);
    const mp3Buf = Buffer.from(await (await fetch(s3UrlWord)).arrayBuffer());
    const localServer = await startLocalMp3Server(mp3Buf);
    try {
      await runBrowserComparison('chromium', chromium, localServer.url, s3UrlWord, s3UrlEx);
      await runBrowserComparison('webkit', webkit, localServer.url, s3UrlWord, s3UrlEx);
    } finally {
      await localServer.close();
    }
  } finally {
    await client.end({ timeout: 5 }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error('Breakdown failed:', err instanceof Error ? err.message : 'unknown error');
  process.exit(1);
});

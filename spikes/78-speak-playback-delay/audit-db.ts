// Read-only diagnostic script for Issue #78:
// Audits vocabulary card word/example audio coverage, storage totals, recent TTS/Speak usage
// records, and (optionally) Neon S3 download headers & latency.
// Never writes to any database or bucket and never prints credentials or PII.
import path from 'node:path';
import { performance } from 'node:perf_hooks';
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
  type NeonTarget,
} from '../../scripts/lib/neon-targets.ts';
import { pnpmSecretOutput, repoRoot } from '../../scripts/lib/node-tools.ts';

const NEON_CLI_VERSION = process.env.NEON_CLI_VERSION ?? '9.9.3';
const targetsFile = path.join(repoRoot, 'scripts', 'neon-targets.json');

function parseArgs(argv: readonly string[]): { targetName: string; measureS3: boolean } {
  let targetName = 'staging';
  let measureS3 = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--target' && argv[i + 1]) {
      targetName = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--measure-s3') {
      measureS3 = true;
    }
  }
  return { targetName, measureS3 };
}

async function fetchStorageUrls(target: NeonTarget) {
  if (!target.storage) {
    return null;
  }
  const listStdout = await pnpmSecretOutput(storageCredentialsListArgs(NEON_CLI_VERSION, target));
  const tokenId = parseStorageTokenId(listStdout, target.storage.credentialName);
  const revealStdout = await pnpmSecretOutput(
    storageCredentialRevealArgs(NEON_CLI_VERSION, target, tokenId),
  );
  const settings = parseStorageCredentials(revealStdout, target.storage);
  return {
    endpoint: target.storage.endpoint,
    bucket: target.storage.bucket,
    urls: createObjectUrls(settings),
  };
}

async function measurePresignedFetch(label: string, url: string) {
  const start = performance.now();
  const res = await fetch(url, { method: 'GET' });
  const ttfbMs = performance.now() - start;
  const buf = await res.arrayBuffer();
  const totalMs = performance.now() - start;
  const headers: Record<string, string | null> = {
    'content-type': res.headers.get('content-type'),
    'content-length': res.headers.get('content-length'),
    'cache-control': res.headers.get('cache-control'),
    etag: res.headers.get('etag'),
    'accept-ranges': res.headers.get('accept-ranges'),
    age: res.headers.get('age'),
    server: res.headers.get('server'),
    'x-cache': res.headers.get('x-cache'),
    'cf-cache-status': res.headers.get('cf-cache-status'),
  };
  return {
    label,
    status: res.status,
    bytes: buf.byteLength,
    ttfbMs: Math.round(ttfbMs * 10) / 10,
    totalMs: Math.round(totalMs * 10) / 10,
    headers,
  };
}

async function main() {
  const { targetName, measureS3 } = parseArgs(process.argv.slice(2));
  const targets = readNeonTargetsFile(targetsFile, (msg) => new Error(msg));
  const target = neonTarget(targets, targetName);

  console.log(
    `\n=== Auditing target: ${targetName} (project=${target.projectId}, branch=${target.branchId}) ===`,
  );

  const connectionString = await fetchNeonDatabaseUrl(
    NEON_CLI_VERSION,
    target,
    targetName,
    (msg) => new Error(msg),
  );

  const { database, client } = createDatabase(connectionString, {
    max: 1,
    applicationName: 'vexto-spike-78-readonly',
  });

  try {
    const t0 = performance.now();
    const tablesRes = await database.transaction(
      async (tx) => {
        const tables = await tx.execute(sql`
          SELECT table_name
          FROM information_schema.tables
          WHERE table_schema = 'public'
          ORDER BY table_name
        `);
        return Array.from(tables).map((r) => String((r as Record<string, unknown>).table_name));
      },
      { accessMode: 'read only' },
    );
    const connectAndFirstQueryMs = Math.round((performance.now() - t0) * 10) / 10;
    console.log(`First read-only query RTT: ${connectAndFirstQueryMs} ms`);
    console.log(`Public tables (${tablesRes.length}): ${tablesRes.join(', ')}`);

    if (!tablesRes.includes('vocabulary_cards') || !tablesRes.includes('audio_assets')) {
      console.log(
        'Target database does not have vexto tables initialized. Skipping detailed audit.',
      );
      return;
    }

    const version = speechVersionOf(speechConfig);

    const report = await database.transaction(
      async (tx) => {
        const q1Start = performance.now();
        await tx.execute(sql`SELECT 1`);
        const warmRttMs = Math.round((performance.now() - q1Start) * 10) / 10;

        const lemmas = Array.from(
          await tx.execute(sql`SELECT id, lemma FROM vocabulary_cards ORDER BY id`),
        ) as Array<{ id: string; lemma: string }>;

        const examples = Array.from(
          await tx.execute(
            sql`SELECT id, card_id, text FROM vocabulary_examples ORDER BY card_id, position, id`,
          ),
        ) as Array<{ id: string; card_id: string; text: string }>;

        const allAudio = Array.from(
          await tx.execute(sql`
            SELECT id, cache_key, object_key, state, byte_size, duration_ms, voice, model_revision, encoding, created_at
            FROM audio_assets
          `),
        ) as Array<{
          id: string;
          cache_key: string;
          object_key: string;
          state: string;
          byte_size: number | null;
          duration_ms: number | null;
          voice: string;
          model_revision: string;
          encoding: string;
          created_at: string;
        }>;

        const audioByState = Array.from(
          await tx.execute(sql`
            SELECT
              CASE WHEN object_key LIKE 'articles/%' THEN 'article' ELSE 'speech' END AS kind,
              state,
              COUNT(*)::int AS count,
              COALESCE(SUM(byte_size), 0)::bigint AS total_bytes,
              ROUND(AVG(byte_size))::int AS avg_bytes,
              ROUND(AVG(duration_ms))::int AS avg_duration_ms
            FROM audio_assets
            GROUP BY 1, 2
            ORDER BY 1, 2
          `),
        );

        const usageSummary = Array.from(
          await tx.execute(sql`
            SELECT
              kind,
              status,
              COUNT(*)::int AS total_count,
              COUNT(*) FILTER (WHERE started_at >= NOW() - INTERVAL '7 days')::int AS last_7d,
              COUNT(*) FILTER (WHERE started_at >= NOW() - INTERVAL '24 hours')::int AS last_24h,
              ROUND(AVG(EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000))::int AS avg_wall_ms,
              ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000))::int AS p50_wall_ms,
              ROUND(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000))::int AS p95_wall_ms,
              ROUND(MAX(EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000))::int AS max_wall_ms,
              ROUND(AVG(cpu_ms))::int AS avg_cpu_ms,
              MAX(started_at) AS latest_at
            FROM usage_records
            WHERE kind IN ('word_tts', 'example_tts', 'speak_transcribe', 'speak_homophone')
            GROUP BY kind, status
            ORDER BY kind, status
          `),
        );

        const recentTts = Array.from(
          await tx.execute(sql`
            SELECT
              kind,
              status,
              started_at,
              ROUND(EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000)::int AS wall_ms,
              cpu_ms,
              audio_ms,
              byte_count,
              error_code
            FROM usage_records
            WHERE kind IN ('word_tts', 'example_tts')
            ORDER BY started_at DESC
            LIMIT 30
          `),
        );

        const recentSpeak = Array.from(
          await tx.execute(sql`
            SELECT
              kind,
              status,
              started_at,
              ROUND(EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000)::int AS wall_ms,
              audio_ms,
              error_code
            FROM usage_records
            WHERE kind IN ('speak_transcribe', 'speak_homophone')
            ORDER BY started_at DESC
            LIMIT 30
          `),
        );

        // Compare Speak timestamps with word_tts/example_tts timestamps within +/- 15s
        const speakWithNearTts = Array.from(
          await tx.execute(sql`
            SELECT
              s.started_at AS speak_started_at,
              s.finished_at AS speak_finished_at,
              t.kind AS tts_kind,
              t.started_at AS tts_started_at,
              ROUND(EXTRACT(EPOCH FROM (t.started_at - s.finished_at)) * 1000)::int AS delta_after_speak_ms,
              ROUND(EXTRACT(EPOCH FROM (t.finished_at - t.started_at)) * 1000)::int AS tts_wall_ms,
              t.cpu_ms AS tts_cpu_ms,
              t.status AS tts_status
            FROM usage_records s
            JOIN usage_records t
              ON t.kind IN ('word_tts', 'example_tts')
             AND t.started_at BETWEEN s.started_at - INTERVAL '2 seconds' AND COALESCE(s.finished_at, s.started_at) + INTERVAL '15 seconds'
            WHERE s.kind = 'speak_transcribe'
            ORDER BY s.started_at DESC
            LIMIT 30
          `),
        );

        const reviewProgressStats = Array.from(
          await tx.execute(sql`
            SELECT mode, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE round > 0)::int AS practiced
            FROM review_progress
            GROUP BY mode
            ORDER BY mode
          `),
        );

        return {
          warmRttMs,
          lemmas,
          examples,
          allAudio,
          audioByState,
          usageSummary,
          recentTts,
          recentSpeak,
          speakWithNearTts,
          reviewProgressStats,
        };
      },
      { accessMode: 'read only' },
    );

    const liveAudioByKey = new Map<string, (typeof report.allAudio)[number]>();
    for (const row of report.allAudio) {
      if (row.state !== 'retiring') {
        liveAudioByKey.set(row.cache_key, row);
      }
    }

    function computeCoverage(texts: string[]) {
      const uniqueKeys = new Set<string>();
      let invalid = 0;
      let ready = 0;
      let pending = 0;
      let missing = 0;
      const sampleReadyKeys: Array<{
        objectKey: string;
        byteSize: number | null;
        durationMs: number | null;
      }> = [];
      for (const raw of texts) {
        const norm = normalizeSpeechText(raw);
        if (norm === '' || norm.length > SPEECH_TEXT_MAX_LENGTH) {
          invalid += 1;
          continue;
        }
        const key = speechCacheKey(norm, version);
        if (uniqueKeys.has(key)) {
          continue;
        }
        uniqueKeys.add(key);
        const row = liveAudioByKey.get(key);
        if (!row) {
          missing += 1;
        } else if (row.state === 'ready') {
          ready += 1;
          if (sampleReadyKeys.length < 3) {
            sampleReadyKeys.push({
              objectKey: row.object_key,
              byteSize: row.byte_size,
              durationMs: row.duration_ms,
            });
          }
        } else {
          pending += 1;
        }
      }
      return {
        rawCount: texts.length,
        uniqueCount: uniqueKeys.size,
        invalid,
        ready,
        pending,
        missing,
        coveragePct:
          uniqueKeys.size > 0 ? Math.round((ready / uniqueKeys.size) * 10000) / 100 : 100,
        sampleReadyKeys,
      };
    }

    const wordCov = computeCoverage(report.lemmas.map((r) => r.lemma));
    const exCov = computeCoverage(report.examples.map((r) => r.text));

    console.log(`\nWarm DB SELECT 1 RTT (from local machine): ${report.warmRttMs} ms`);
    console.log('\n--- Review Progress Stats ---');
    console.table(report.reviewProgressStats);
    console.log('\n--- Audio Assets by Kind & State ---');
    console.table(report.audioByState);
    console.log('\n--- Vocabulary Audio Coverage (current speech config version) ---');
    console.log('Config version:', version);
    console.table([
      {
        scope: 'card_words (lemmas)',
        rawCount: wordCov.rawCount,
        uniqueCount: wordCov.uniqueCount,
        ready: wordCov.ready,
        pending: wordCov.pending,
        missing: wordCov.missing,
        coveragePct: `${wordCov.coveragePct}%`,
      },
      {
        scope: 'card_examples',
        rawCount: exCov.rawCount,
        uniqueCount: exCov.uniqueCount,
        ready: exCov.ready,
        pending: exCov.pending,
        missing: exCov.missing,
        coveragePct: `${exCov.coveragePct}%`,
      },
    ]);

    console.log('\n--- Usage Records Summary (word_tts, example_tts, speak_*) ---');
    console.table(report.usageSummary);

    console.log('\n--- Recent 20 word_tts / example_tts Records ---');
    console.table(report.recentTts.slice(0, 20));

    console.log('\n--- Recent 15 speak_transcribe / speak_homophone Records ---');
    console.table(report.recentSpeak.slice(0, 15));

    console.log('\n--- Speak Transcriptions Correlated with Nearby TTS Synthesis (-2s..+15s) ---');
    console.table(report.speakWithNearTts);

    if (measureS3 && target.storage) {
      console.log('\n--- Neon S3 Presigned GET Latency & Headers (from local machine) ---');
      const s3 = await fetchStorageUrls(target);
      if (s3) {
        const samples = [
          ...wordCov.sampleReadyKeys.slice(0, 2).map((s, i) => ({ label: `word-${i + 1}`, ...s })),
          ...exCov.sampleReadyKeys.slice(0, 2).map((s, i) => ({ label: `example-${i + 1}`, ...s })),
        ];
        const results = [];
        for (const s of samples) {
          const signStart = performance.now();
          const url = await s3.urls.getUrl(s.objectKey, 600);
          const signMs = Math.round((performance.now() - signStart) * 100) / 100;
          const cold = await measurePresignedFetch(`${s.label} (1st)`, url);
          const warm = await measurePresignedFetch(`${s.label} (2nd same-URL)`, url);
          results.push({
            label: s.label,
            signMs,
            byteSize: s.byteSize,
            durationMs: s.durationMs,
            firstTtfbMs: cold.ttfbMs,
            firstTotalMs: cold.totalMs,
            secondTtfbMs: warm.ttfbMs,
            secondTotalMs: warm.totalMs,
            cacheControl: cold.headers['cache-control'],
            acceptRanges: cold.headers['accept-ranges'],
            server: cold.headers.server,
          });
        }
        console.table(results);
      }
    }
  } finally {
    await client.end({ timeout: 5 }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error('Audit failed:', err instanceof Error ? err.message : 'unknown error');
  process.exit(1);
});

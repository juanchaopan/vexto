// Read-only diagnostic script for Issue #78:
// Cross-references Vercel CDN request logs with staging DB `operation_receipts`,
// `usage_records`, and `audio_assets` durations to decompose real-world Speak vs Spell
// post-judgment playback latency on iPhone Safari and Desktop browsers.
// Never writes to any database and never prints credentials, emails, or raw vocabulary text.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { normalizeSpeechText, speechCacheKey } from '../../src/features/audio/index.ts';
import { speechConfig, speechVersionOf } from '../../src/lib/config/speech-config.ts';
import { createDatabase } from '../../src/lib/db/client.ts';
import { fetchNeonDatabaseUrl, readNeonTargetsFile } from '../../scripts/lib/local-import-cli.ts';
import { neonTarget } from '../../scripts/lib/neon-targets.ts';
import { repoRoot } from '../../scripts/lib/node-tools.ts';

const NEON_CLI_VERSION = process.env.NEON_CLI_VERSION ?? '9.9.3';
const targetsFile = path.join(repoRoot, 'scripts', 'neon-targets.json');

type VercelReq = {
  timestamp: string;
  tsMs: number;
  requestPath: string;
  requestMethod: string;
  httpStatus: number;
  edgeNetworkRegion: string;
  device: string;
};

function classifyDevice(ua: string): string {
  if (/iPhone/i.test(ua)) return 'iPhone-Safari';
  if (/iPad/i.test(ua)) return 'iPad-Safari';
  if (/Android/i.test(ua)) return 'Android';
  if (/Windows/i.test(ua)) return 'Desktop-Win';
  if (/Macintosh/i.test(ua)) return 'Desktop-Mac';
  return 'Other';
}

function readTextAutoEncoding(filePath: string): string {
  const buf = readFileSync(filePath);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

function loadVercelRequests(filePath: string): VercelReq[] {
  const lines = readTextAutoEncoding(filePath).split(/\r?\n/).filter(Boolean);
  const reqs: VercelReq[] = [];
  for (const line of lines) {
    const obj = JSON.parse(line) as { type?: string; data?: Record<string, unknown> };
    if (obj.type !== 'request' || !obj.data) continue;
    const ts = String(obj.data.timestamp ?? '');
    const tsMs = Date.parse(ts);
    if (Number.isNaN(tsMs)) continue;
    reqs.push({
      timestamp: ts,
      tsMs,
      requestPath: String(obj.data.requestPath ?? ''),
      requestMethod: String(obj.data.requestMethod ?? ''),
      httpStatus: Number(obj.data.httpStatus ?? 0),
      edgeNetworkRegion: String(obj.data.edgeNetworkRegion ?? ''),
      device: classifyDevice(String(obj.data.clientUserAgent ?? '')),
    });
  }
  reqs.sort((a, b) => a.tsMs - b.tsMs);
  return reqs;
}

function stats(values: number[]) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  return {
    n: sorted.length,
    min: sorted[0],
    p50: pct(0.5),
    avg: Math.round(sum / sorted.length),
    p90: pct(0.9),
    max: sorted[sorted.length - 1],
  };
}

async function main() {
  const logFile = process.argv[2];
  if (!logFile) {
    throw new Error('Pass path to vercel-requests.jsonl');
  }
  const reqs = loadVercelRequests(logFile);
  console.log(`Loaded ${reqs.length} Vercel CDN requests.`);

  // Summarize by device & path
  const byDevicePath = new Map<string, number>();
  for (const r of reqs) {
    const k = `${r.device} | ${r.requestMethod} ${r.requestPath}`;
    byDevicePath.set(k, (byDevicePath.get(k) ?? 0) + 1);
  }
  console.log('\n--- Request Counts by Device & Endpoint ---');
  console.table(
    [...byDevicePath.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, count]) => ({ endpoint: k, count })),
  );

  // Connect to staging DB (read-only) to get exact receipt timestamps and audio durations
  const targets = readNeonTargetsFile(targetsFile, (msg) => new Error(msg));
  const target = neonTarget(targets, 'staging');
  const connectionString = await fetchNeonDatabaseUrl(
    NEON_CLI_VERSION,
    target,
    'staging',
    (msg) => new Error(msg),
  );
  const { database, client } = createDatabase(connectionString, {
    max: 1,
    applicationName: 'vexto-spike-78-log-correlate',
  });

  try {
    const version = speechVersionOf(speechConfig);
    const { receipts, speakUsages, cardFirstExampleByLemma } = await database.transaction(
      async (tx) => {
        const receiptsRows = Array.from(
          await tx.execute(sql`
              SELECT
                created_at,
                kind,
                response_status,
                response_body
              FROM operation_receipts
              WHERE kind = 'review.submit'
              ORDER BY created_at ASC
            `),
        ) as Array<{
          created_at: string;
          kind: string;
          response_status: number;
          response_body: { data?: { result?: string; answer?: string; round?: number } } | null;
        }>;

        const speakUsageRows = Array.from(
          await tx.execute(sql`
              SELECT kind, started_at, finished_at, resource_id, status
              FROM usage_records
              WHERE kind IN ('speak_transcribe', 'speak_homophone')
                AND started_at >= NOW() - INTERVAL '12 hours'
              ORDER BY started_at ASC
            `),
        ) as Array<{
          kind: string;
          started_at: string;
          finished_at: string | null;
          resource_id: string | null;
          status: string;
        }>;

        const audioRows = Array.from(
          await tx.execute(sql`
              SELECT cache_key, duration_ms, byte_size
              FROM audio_assets
              WHERE state = 'ready' AND object_key LIKE 'speech/%'
            `),
        ) as Array<{ cache_key: string; duration_ms: number; byte_size: number }>;

        const cardRows = Array.from(
          await tx.execute(sql`
              SELECT c.id, c.lemma, e.text AS first_example_text
              FROM vocabulary_cards c
              LEFT JOIN vocabulary_examples e ON e.card_id = c.id AND e.position = 0
            `),
        ) as Array<{ id: string; lemma: string; first_example_text: string | null }>;

        const audioDurationByKey = new Map<string, { durationMs: number; byteSize: number }>();
        for (const r of audioRows) {
          audioDurationByKey.set(r.cache_key, {
            durationMs: Number(r.duration_ms),
            byteSize: Number(r.byte_size),
          });
        }

        const cardFirstExampleByLemma = new Map<
          string,
          { wordDurationMs: number | null; exDurationMs: number | null }
        >();
        for (const c of cardRows) {
          const wKey = speechCacheKey(normalizeSpeechText(c.lemma), version);
          const eKey = c.first_example_text
            ? speechCacheKey(normalizeSpeechText(c.first_example_text), version)
            : null;
          cardFirstExampleByLemma.set(c.lemma, {
            wordDurationMs: audioDurationByKey.get(wKey)?.durationMs ?? null,
            exDurationMs: eKey ? (audioDurationByKey.get(eKey)?.durationMs ?? null) : null,
          });
        }

        return {
          receipts: receiptsRows,
          speakUsages: speakUsageRows,
          audioDurationByKey,
          cardFirstExampleByLemma,
        };
      },
      { accessMode: 'read only' },
    );

    // Build lookup of receipts in the log window
    const minTs = reqs[0]?.tsMs ?? 0;
    const maxTs = reqs[reqs.length - 1]?.tsMs ?? 0;
    const windowReceipts = receipts
      .map((r) => ({
        tsMs: Date.parse(r.created_at),
        result: r.response_body?.data?.result ?? null,
        answer: r.response_body?.data?.answer ?? null,
        round: r.response_body?.data?.round ?? null,
      }))
      .filter((r) => r.tsMs >= minTs - 10_000 && r.tsMs <= maxTs + 10_000);

    console.log(
      `\nMatched ${windowReceipts.length} operation_receipts and ${speakUsages.length} speak usage_records in 11h window.`,
    );

    // Find every submit event (POST /api/review/speak or POST /api/review/submit)
    type CardTrace = {
      idx: number;
      timeUtc: string;
      device: string;
      mode: 'speak' | 'spell-or-translate';
      edge: string;
      submitToReceiptMs: number | null;
      receiptToWordReqMs: number | null;
      submitToWordReqMs: number | null;
      wordReqToExReqMs: number | null;
      wordDurMs: number | null;
      estWordOverheadMs: number | null;
      exReqToNextReqMs: number | null;
      exDurMs: number | null;
      estExOverheadMs: number | null;
      playedExampleBeforeSubmit: boolean;
      wordReqToNextReqMs: number | null;
      outcome: string;
    };

    const traces: CardTrace[] = [];

    for (let i = 0; i < reqs.length; i += 1) {
      const r = reqs[i];
      if (
        r.requestMethod !== 'POST' ||
        (r.requestPath !== '/api/review/speak' && r.requestPath !== '/api/review/submit')
      ) {
        continue;
      }
      if (r.httpStatus !== 200) continue;

      const mode = r.requestPath === '/api/review/speak' ? 'speak' : 'spell-or-translate';

      // Look back up to 30s for a manual Play example before this submit (same device, after previous /api/review/next)
      let playedExampleBeforeSubmit = false;
      for (let k = i - 1; k >= 0; k -= 1) {
        const prev = reqs[k];
        if (prev.device !== r.device) continue;
        if (r.tsMs - prev.tsMs > 60_000) break;
        if (prev.requestPath === '/api/review/next') break;
        if (prev.requestPath === '/api/review/speak' || prev.requestPath === '/api/review/submit')
          break;
        if (prev.requestPath === '/api/media/playback') {
          playedExampleBeforeSubmit = true;
          break;
        }
      }

      // Find nearest receipt after r.tsMs within 15s (for speak) or 3s (for submit)
      const maxReceiptWait = mode === 'speak' ? 15_000 : 3_000;
      const receipt = windowReceipts.find(
        (rc) => rc.tsMs >= r.tsMs - 200 && rc.tsMs <= r.tsMs + maxReceiptWait,
      );

      // Collect following requests from same device until next submit or > 25s
      const after: VercelReq[] = [];
      for (let j = i + 1; j < reqs.length; j += 1) {
        const nxt = reqs[j];
        if (nxt.device !== r.device) continue;
        if (nxt.tsMs - r.tsMs > 30_000) break;
        if (nxt.requestPath === '/api/review/speak' || nxt.requestPath === '/api/review/submit') {
          break;
        }
        after.push(nxt);
        if (nxt.requestPath === '/api/review/next') {
          break;
        }
      }

      const playbacks = after.filter((a) => a.requestPath === '/api/media/playback');
      const nextReq = after.find((a) => a.requestPath === '/api/review/next');

      const wordReq = playbacks[0] ?? null;
      const exReq = playbacks[1] ?? null;

      const audioInfo = receipt?.answer ? cardFirstExampleByLemma.get(receipt.answer) : undefined;
      const wordDurMs = audioInfo?.wordDurationMs ?? null;
      const exDurMs = audioInfo?.exDurationMs ?? null;

      const submitToReceiptMs = receipt ? receipt.tsMs - r.tsMs : null;
      const receiptToWordReqMs = receipt && wordReq ? wordReq.tsMs - receipt.tsMs : null;
      const submitToWordReqMs = wordReq ? wordReq.tsMs - r.tsMs : null;
      const wordReqToExReqMs = wordReq && exReq ? exReq.tsMs - wordReq.tsMs : null;
      const exReqToNextReqMs = exReq && nextReq ? nextReq.tsMs - exReq.tsMs : null;
      const wordReqToNextReqMs = wordReq && nextReq ? nextReq.tsMs - wordReq.tsMs : null;

      // IMPORTANT:
      // wordReq.tsMs -> exReq.tsMs = [POST /api/media/playback(word) RTT] + [S3 fetch & audio start] + [wordDurMs] + [300ms step delay]
      // Therefore: estWordOverheadMs = wordReqToExReqMs - wordDurMs - 300
      const estWordOverheadMs =
        wordReqToExReqMs !== null && wordDurMs !== null ? wordReqToExReqMs - wordDurMs - 300 : null;
      // exReq.tsMs -> nextReq.tsMs = [POST /api/media/playback(example) RTT] + [S3 fetch & audio start] + [exDurMs] + [300ms step delay]
      // Note: user might have pressed manual Next early! If estExOverheadMs < 0, user pressed Next early.
      const estExOverheadMs =
        exReqToNextReqMs !== null && exDurMs !== null ? exReqToNextReqMs - exDurMs - 300 : null;

      traces.push({
        idx: traces.length + 1,
        timeUtc: r.timestamp.slice(11, 23),
        device: r.device,
        mode,
        edge: r.edgeNetworkRegion,
        submitToReceiptMs,
        receiptToWordReqMs,
        submitToWordReqMs,
        wordReqToExReqMs,
        wordDurMs,
        estWordOverheadMs,
        exReqToNextReqMs,
        exDurMs,
        estExOverheadMs,
        playedExampleBeforeSubmit,
        wordReqToNextReqMs,
        outcome: receipt?.result ?? (playbacks.length === 0 ? 'invalid-or-no-audio' : 'unknown'),
      });
    }

    console.log('\n--- Reconstructed Real Review Card Timelines (all matched cards) ---');
    console.table(traces);

    // Aggregate statistics by device + mode
    const groups = new Map<string, CardTrace[]>();
    for (const t of traces) {
      const k = `${t.device} | ${t.mode}`;
      const list = groups.get(k) ?? [];
      list.push(t);
      groups.set(k, list);
    }

    console.log('\n=== Aggregated Real-World Latency Summary ===');
    for (const [key, list] of groups) {
      const validWord = list
        .map((t) => t.estWordOverheadMs)
        .filter((v): v is number => v !== null && v >= 0 && v < 15_000);
      const validEx = list
        .map((t) => t.estExOverheadMs)
        .filter((v): v is number => v !== null && v >= 0 && v < 15_000);
      const receiptToWord = list
        .map((t) => t.receiptToWordReqMs)
        .filter((v): v is number => v !== null && v >= 0 && v < 5_000);
      const submitToReceipt = list
        .map((t) => t.submitToReceiptMs)
        .filter((v): v is number => v !== null && v >= 0 && v < 15_000);
      // For cards where example was cached (playedExampleBeforeSubmit = true, 1 playback req only):
      // wordReqToNextReqMs = wordOverhead + wordDur + 300 + exS3Overhead + exDur + 300
      const cachedExTotalOverhead = list
        .filter(
          (t) =>
            t.playedExampleBeforeSubmit &&
            t.wordReqToExReqMs === null &&
            t.wordReqToNextReqMs !== null &&
            t.wordDurMs !== null &&
            t.exDurMs !== null,
        )
        .map((t) => t.wordReqToNextReqMs! - t.wordDurMs! - t.exDurMs! - 600)
        .filter((v) => v >= 0 && v < 15_000);

      console.log(`\nGroup: ${key} (total submits=${list.length})`);
      console.table([
        { metric: 'submit -> DB receipt (AI judge + DB)', ...(stats(submitToReceipt) ?? { n: 0 }) },
        {
          metric: 'DB receipt -> word playback req arrives (resp RTT)',
          ...(stats(receiptToWord) ?? { n: 0 }),
        },
        {
          metric: 'WORD overhead (playback API + S3 + audio start)',
          ...(stats(validWord) ?? { n: 0 }),
        },
        {
          metric: 'EXAMPLE overhead (playback API + S3 + audio start)',
          ...(stats(validEx) ?? { n: 0 }),
        },
        {
          metric: 'COMBINED overhead when example URL pre-cached',
          ...(stats(cachedExTotalOverhead) ?? { n: 0 }),
        },
      ]);
    }
  } finally {
    await client.end({ timeout: 5 }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error('Analysis failed:', err instanceof Error ? err.message : 'unknown error');
  process.exit(1);
});

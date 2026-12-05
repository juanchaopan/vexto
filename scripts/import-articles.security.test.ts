// Security tests for local article import (.docs/design/rules.md, 本机导入文章 & 权限和数据隔离):
// hostile sourceUrl payloads in JSON and Markdown are rejected before touching PostgreSQL;
// CLI errors, Neon credential parsers and progress/summary formatting never leak database URLs,
// S3 secrets or article body text; and imported articles (`origin = 'import'`, `source_url = null`)
// remain gated behind Clerk authentication, active membership and terms acceptance on Web API routes.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DrizzleQueryError, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GET as readArticle } from '../src/app/api/articles/[id]/route.ts';
import { GET as listArticles } from '../src/app/api/articles/route.ts';
import { POST as requestPlayback } from '../src/app/api/media/playback/route.ts';
import {
  signInAsMember,
  signInToClerk,
  signOutOfClerk,
  uniqueEmail,
} from '../src/features/account/testing.ts';
import { articles } from '../src/features/articles/index.ts';
import { AUDIO_CONTENT_TYPE, audioAssets } from '../src/features/audio/index.ts';
import {
  importLocalArticles,
  type ArticleSynthesizerLoader,
  type LocalArticleImportItemResult,
} from '../src/features/collection/index.ts';
import { uniqueWord } from '../src/features/reading/testing.ts';
import type { ErrorCode } from '../src/lib/api/errors.ts';
import { expectApiError, jsonRequest, readSuccess } from '../src/lib/api/testing.ts';
import { closeDatabase, getDatabase } from '../src/lib/db/client.ts';
import {
  createObjectStorage,
  storageSettingsFromEnv,
  type ObjectStorage,
} from '../src/lib/storage/object-storage.ts';
import {
  describeImportError,
  formatImportItemLine,
  formatImportSummary,
} from './lib/import-articles-cli.ts';
import { parseStorageCredentials, parseStorageTokenId } from './lib/neon-targets.ts';

vi.mock(
  '@clerk/nextjs/server',
  async () => (await import('../src/features/account/testing.ts')).clerkServerStandIn,
);
vi.mock('next/server', async () =>
  (await import('../src/features/account/testing.ts')).nextServerStandIn(),
);

let workDir: string;
let storage: ObjectStorage;
const importedArticleIds: string[] = [];

const IMPORT_PLACES = [
  'river',
  'orchard',
  'harbor',
  'meadow',
  'canyon',
  'glacier',
  'prairie',
  'delta',
];
const IMPORT_ADJECTIVES = [
  'calm',
  'bright',
  'quiet',
  'swift',
  'gentle',
  'coastal',
  'distant',
  'northern',
  'autumn',
  'golden',
  'silver',
  'misty',
  'breezy',
  'woodland',
  'alpine',
  'narrow',
  'winding',
  'sheltered',
  'tranquil',
  'open',
];

/**
 * Generates English paragraphs (10 words per sentence, 5 sentences per paragraph) without digits
 * or words used by hostile full-text search tests running against the shared database.
 */
function importParagraphs(seed: string, sentenceCount: number): string[] {
  const sentences = Array.from({ length: sentenceCount }, (_, index) => {
    const place = IMPORT_PLACES[index % IMPORT_PLACES.length];
    const adjective = IMPORT_ADJECTIVES[index % IMPORT_ADJECTIVES.length];
    return `Survey ${seed} spotted ${adjective} birds near the ${place} this morning.`;
  });
  const paragraphs: string[] = [];
  for (let start = 0; start < sentences.length; start += 5) {
    paragraphs.push(sentences.slice(start, start + 5).join(' '));
  }
  return paragraphs;
}

function buildUploader(): ArticleSynthesizerLoader {
  return async () => ({
    voice: {
      provider: 'test-speech',
      model: 'supertonic-3',
      voice: 'F1',
      modelRevision: 'sec-test-rev',
      encoding: 'mp3-mono-32k-sec',
    },
    async synthesize({ objectKey, sentences }) {
      const mp3Stub = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
      await storage.putObject(objectKey, mp3Stub, AUDIO_CONTENT_TYPE);
      return {
        byteSize: mp3Stub.byteLength,
        durationMs: sentences.length * 1200,
        sentenceTimings: sentences.map((_, i) => ({ startMs: i * 1200, endMs: i * 1200 + 950 })),
        cpuMs: 10,
      };
    },
  });
}

beforeAll(async () => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  workDir = await mkdtemp(path.join(tmpdir(), 'vexto-import-sec-'));
  storage = createObjectStorage(storageSettingsFromEnv());
});

afterAll(async () => {
  vi.restoreAllMocks();
  try {
    const database = getDatabase();
    for (const articleId of importedArticleIds) {
      const [article] = await database
        .select({ audioAssetId: articles.audioAssetId })
        .from(articles)
        .where(eq(articles.id, articleId));
      await database.delete(articles).where(eq(articles.id, articleId));
      if (article?.audioAssetId) {
        const [asset] = await database
          .delete(audioAssets)
          .where(eq(audioAssets.id, article.audioAssetId))
          .returning({ objectKey: audioAssets.objectKey });
        if (asset?.objectKey) {
          await storage.deleteObject(asset.objectKey);
        }
      }
    }
  } finally {
    await closeDatabase();
    if (workDir) {
      await rm(workDir, { recursive: true, force: true });
    }
  }
});

describe('hostile sourceUrl inputs in local JSON and Markdown files', () => {
  it('rejects non-https, script, data, whitespace and control-character URLs without DB writes', async () => {
    const marker = uniqueWord();
    const paragraphs = importParagraphs(marker, 20);
    const hostileUrls = [
      'javascript:alert(1)',
      'http://insecure.example/a',
      'data:text/html,foo',
      'https://example.org/path with spaces',
      'https://example.org/ctrl\u0007char',
      'https://example.org/newline\ninjection',
      'https://user:pass@example.org/embedded-creds',
    ];

    const subDir = await mkdtemp(path.join(workDir, 'urls-'));

    await writeFile(
      path.join(subDir, '01-json-hostile.json'),
      JSON.stringify(
        hostileUrls.map((sourceUrl, idx) => ({
          title: `Hostile JSON ${marker} ${idx}`,
          paragraphs,
          sourceUrl,
        })),
      ),
      'utf8',
    );

    await writeFile(
      path.join(subDir, '02-md-javascript.md'),
      `---\nsourceUrl: javascript:alert(1)\n---\n# MD Hostile ${marker} JS\n\n${paragraphs.join('\n\n')}`,
      'utf8',
    );
    await writeFile(
      path.join(subDir, '03-md-http.md'),
      `---\nsourceUrl: http://insecure.example/a\n---\n# MD Hostile ${marker} HTTP\n\n${paragraphs.join('\n\n')}`,
      'utf8',
    );
    await writeFile(
      path.join(subDir, '04-md-data.md'),
      `---\nsourceUrl: data:text/html,foo\n---\n# MD Hostile ${marker} Data\n\n${paragraphs.join('\n\n')}`,
      'utf8',
    );
    await writeFile(
      path.join(subDir, '05-md-whitespace.md'),
      `---\nsourceUrl: https://example.org/bad path\n---\n# MD Hostile ${marker} Space\n\n${paragraphs.join('\n\n')}`,
      'utf8',
    );
    await writeFile(
      path.join(subDir, '06-md-creds.md'),
      `---\nsourceUrl: https://user:pass@example.org/private\n---\n# MD Hostile ${marker} Creds\n\n${paragraphs.join('\n\n')}`,
      'utf8',
    );

    let synthCalled = false;
    const summary = await importLocalArticles({
      inputPath: subDir,
      feedKey: 'nasa-technology',
      database: getDatabase(),
      storage,
      synthesizer: async () => {
        synthCalled = true;
        throw new Error('Must not synthesize invalid items');
      },
    });

    const expectedTotal = hostileUrls.length + 5;
    expect(summary).toMatchObject({
      total: expectedTotal,
      imported: 0,
      skippedDuplicate: 0,
      skippedInvalid: expectedTotal,
      failed: 0,
    });
    expect(summary.items.every((item) => item.status === 'skipped_invalid')).toBe(true);
    expect(synthCalled).toBe(false);

    const inserted = await getDatabase()
      .select({ id: articles.id, title: articles.title })
      .from(articles);
    expect(inserted.filter((row) => row.title.includes(marker))).toEqual([]);
  });
});

describe('no secret or raw body leakage in CLI errors, credential parsers and output formatting', () => {
  const dbUrl = 'postgresql://neondb_owner:ultraSecretDbPass99@ep-test.neon.tech/neondb';
  const s3Secret = 'neon_s3_secret_access_key_DO_NOT_LEAK_42';
  const tokenSecret = 'tok_secret_id_DO_NOT_LEAK_77';
  const rawBodyText = 'CONFIDENTIAL_RAW_ARTICLE_BODY_SHOULD_NEVER_APPEAR_IN_LOGS';

  it('never exposes secrets or article body through describeImportError or Neon parsers', () => {
    const errors: unknown[] = [
      new Error(`Connection refused: ${dbUrl}`),
      Object.assign(new Error(`SQL fail ${dbUrl} body=${rawBodyText}`), {
        name: 'PostgresError',
        code: '22000',
      }),
      new Error(`S3 putObject failed with secret ${s3Secret}`),
      new DrizzleQueryError(
        `INSERT INTO articles (body_text) VALUES ($1) -- ${dbUrl}`,
        [rawBodyText, s3Secret],
        Object.assign(new Error(`failed ${dbUrl}`), {
          name: 'PostgresError',
          code: '42703',
        }),
      ),
    ];
    for (const err of errors) {
      const text = describeImportError(err);
      expect(text).not.toContain('ultraSecretDbPass99');
      expect(text).not.toContain(s3Secret);
      expect(text).not.toContain(rawBodyText);
    }

    const storageTarget = {
      bucket: 'vexto-staging-audio',
      endpoint: 'https://storage.example.test',
      region: 'us-east-2',
      credentialName: 'vexto-staging',
    };

    const captureError = (fn: () => unknown): string => {
      try {
        fn();
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      throw new Error('Expected function to throw.');
    };

    const tokenErr = captureError(() =>
      parseStorageTokenId(`bad output ${tokenSecret}`, 'vexto-staging'),
    );
    expect(tokenErr).toContain('valid storage credentials list');
    expect(tokenErr).not.toContain(tokenSecret);

    const credErr = captureError(() =>
      parseStorageCredentials(
        JSON.stringify({ token_id: tokenSecret, s3_secret_access_key: `${s3Secret} ` }),
        storageTarget,
      ),
    );
    expect(credErr).toContain('valid storage credentials');
    expect(credErr).not.toContain(tokenSecret);
    expect(credErr).not.toContain(s3Secret);
  });

  it('keeps progress and summary output free of raw body text and credentials', async () => {
    const subDir = await mkdtemp(path.join(workDir, 'fmt-'));
    const mdPath = path.join(subDir, 'essay.md');
    const bodyParagraphs = [rawBodyText, ...importParagraphs(uniqueWord(), 20)];
    await writeFile(mdPath, `# Formatted Output Test\n\n${bodyParagraphs.join('\n\n')}`, 'utf8');

    const lines: string[] = [];
    const summary = await importLocalArticles({
      inputPath: mdPath,
      feedKey: 'nasa-technology',
      dryRun: true,
      database: getDatabase(),
      storage,
      synthesizer: async () => {
        throw new Error('dry-run must not load synthesizer');
      },
      onProgress: (event: LocalArticleImportItemResult) => {
        lines.push(formatImportItemLine(event, true));
      },
    });
    lines.push(formatImportSummary(summary));

    const combined = lines.join('\n');
    expect(combined).toContain('essay.md');
    expect(combined).toContain('Summary (dry-run):');
    expect(combined).not.toContain(rawBodyText);
    expect(combined).not.toContain('ultraSecretDbPass99');
    expect(combined).not.toContain(s3Secret);
  });
});

describe('Web API access control for imported articles (origin = import, source_url = null)', () => {
  let importedArticleId: string;
  let importedKeyword: string;

  beforeAll(async () => {
    importedKeyword = uniqueWord();
    const subDir = await mkdtemp(path.join(workDir, 'auth-'));
    const filePath = path.join(subDir, 'imported-auth.md');
    const paragraphs = importParagraphs(importedKeyword, 20);
    await writeFile(
      filePath,
      `# Imported Access Check ${importedKeyword}\n\n${paragraphs.join('\n\n')}`,
      'utf8',
    );

    const summary = await importLocalArticles({
      inputPath: filePath,
      feedKey: 'nasa-technology',
      database: getDatabase(),
      storage,
      synthesizer: buildUploader(),
    });
    expect(summary.imported).toBe(1);
    importedArticleId = summary.items[0].articleId!;
    importedArticleIds.push(importedArticleId);

    const [row] = await getDatabase()
      .select({ origin: articles.origin, sourceUrl: articles.sourceUrl })
      .from(articles)
      .where(eq(articles.id, importedArticleId));
    expect(row).toEqual({ origin: 'import', sourceUrl: null });
  });

  const callEndpoints = (): Array<[string, () => Promise<Response>]> => [
    [
      'GET /api/articles',
      () => listArticles(new Request(`http://localhost:3000/api/articles?q=${importedKeyword}`)),
    ],
    [
      'GET /api/articles/:id',
      () =>
        readArticle(new Request(`http://localhost:3000/api/articles/${importedArticleId}`), {
          params: Promise.resolve({ id: importedArticleId }),
        }),
    ],
    [
      'POST /api/media/playback',
      () =>
        requestPlayback(
          jsonRequest('/api/media/playback', { kind: 'article', articleId: importedArticleId }),
        ),
    ],
  ];

  const deniedCases: Array<[string, () => Promise<unknown>, ErrorCode]> = [
    ['without Clerk session', async () => signOutOfClerk(), 'UNAUTHENTICATED'],
    [
      'for non-member Clerk user',
      async () => signInToClerk([{ address: uniqueEmail('import-outsider') }]),
      'NOT_A_MEMBER',
    ],
    ['for revoked member', () => signInAsMember({ status: 'revoked' }), 'NOT_A_MEMBER'],
    [
      'for active member without accepted terms',
      () => signInAsMember({ termsVersion: null }),
      'TERMS_REQUIRED',
    ],
  ];

  it.each(deniedCases)('refuses all three Web API endpoints %s', async (_, arrange, code) => {
    await arrange();
    for (const [, invoke] of callEndpoints()) {
      await expectApiError(await invoke(), code);
    }
  });

  it('allows an active member with accepted terms to list, read (sourceUrl: null) and play the imported article', async () => {
    await signInAsMember();

    const listed = (await readSuccess(
      await listArticles(new Request(`http://localhost:3000/api/articles?q=${importedKeyword}`)),
    )) as { data: Array<{ id: string }> };
    expect(listed.data.map((entry) => entry.id)).toContain(importedArticleId);

    const detail = (await readSuccess(
      await readArticle(new Request(`http://localhost:3000/api/articles/${importedArticleId}`), {
        params: Promise.resolve({ id: importedArticleId }),
      }),
    )) as { data: { id: string; sourceUrl: string | null; sentences: unknown[] } };
    expect(detail.data.id).toBe(importedArticleId);
    expect(detail.data.sourceUrl).toBeNull();
    expect(detail.data.sentences.length).toBeGreaterThan(0);

    const playback = (await readSuccess(
      await requestPlayback(
        jsonRequest('/api/media/playback', { kind: 'article', articleId: importedArticleId }),
      ),
    )) as { data: { url: string; expiresAt: string; durationMs: number } };
    expect(playback.data.url).toMatch(/^https?:\/\//);
    expect(playback.data.durationMs).toBeGreaterThan(0);
  });
});

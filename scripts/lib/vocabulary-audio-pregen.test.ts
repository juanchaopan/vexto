import { describe, expect, it, vi } from 'vitest';
import {
  AUDIO_CONTENT_TYPE,
  SPEECH_TEXT_MAX_LENGTH,
  speechCacheKey,
  type AudioVersion,
  type ClaimedAudioRow,
  type LiveAudioRow,
} from '../../src/features/audio/index.ts';
import {
  NarrationError,
  type Mp3Encoder,
  type SpeechEngine,
} from '../../src/features/speech/index.ts';
import {
  IMMUTABLE_AUDIO_CACHE_CONTROL,
  type ObjectStorage,
  type PutObjectOptions,
} from '../../src/lib/storage/object-storage.ts';
import {
  createLocalSpeechItemSynthesizer,
  pregenerateVocabularyAudio,
  type SpeechItemSynthesizer,
  type SpeechItemSynthesizerLoader,
  type VocabularyAudioPregenItemEvent,
  type VocabularyAudioPregenScan,
  type VocabularyAudioPregenStore,
  type VocabularyAudioPregenSummary,
} from './vocabulary-audio-pregen.ts';

const TEST_VERSION: AudioVersion = {
  voice: 'F1',
  modelRevision: 'aafc6e32416a594460b32413efc49d7fe4ce6d46',
  encoding: 'mp3-32k-mono-v1',
};

type FakeRow = LiveAudioRow & { cacheKey: string; retired?: boolean };

function createHarness(options: {
  texts: readonly string[];
  readyTexts?: readonly string[];
  synthesize?: (text: string) => Promise<{ mp3: Uint8Array; durationMs: number }>;
}) {
  let seq = 0;
  const rowsByCacheKey = new Map<string, FakeRow>();
  const rowsById = new Map<string, FakeRow>();
  const objects = new Map<
    string,
    { body: Uint8Array; contentType: string; cacheControl?: string }
  >();

  for (const readyText of options.readyTexts ?? []) {
    seq += 1;
    const id = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
    const cacheKey = speechCacheKey(readyText, TEST_VERSION);
    const row: FakeRow = {
      id,
      cacheKey,
      objectKey: `speech/${id}.mp3`,
      state: 'ready',
      byteSize: 2048,
      durationMs: 900,
    };
    rowsByCacheKey.set(cacheKey, row);
    rowsById.set(id, row);
  }

  const deletedObjects: string[] = [];
  const deletedPendingIds: string[] = [];
  const retiredPendingIds: string[] = [];
  const deletedRetiringIds: string[] = [];
  const synthesizedTexts: string[] = [];

  const store: VocabularyAudioPregenStore = {
    listVocabularyTexts: vi.fn(async () => options.texts),
    findReadyCacheKeys: vi.fn(async (cacheKeys: readonly string[]) => {
      const ready = new Set<string>();
      for (const key of cacheKeys) {
        if (rowsByCacheKey.get(key)?.state === 'ready') {
          ready.add(key);
        }
      }
      return ready;
    }),
    claimSpeechRow: vi.fn(async (text: string, version: AudioVersion): Promise<ClaimedAudioRow> => {
      const cacheKey = speechCacheKey(text, version);
      const existing = rowsByCacheKey.get(cacheKey);
      if (existing && !existing.retired) {
        return { row: existing, created: false };
      }
      seq += 1;
      const id = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
      const createdRow: FakeRow = {
        id,
        cacheKey,
        objectKey: `speech/${id}.mp3`,
        state: 'pending',
        byteSize: null,
        durationMs: null,
      };
      rowsByCacheKey.set(cacheKey, createdRow);
      rowsById.set(id, createdRow);
      return { row: createdRow, created: true };
    }),
    markReady: vi.fn(async (audioId: string, audio: { byteSize: number; durationMs: number }) => {
      const row = rowsById.get(audioId);
      if (!row || row.retired || row.state !== 'pending') {
        return false;
      }
      row.state = 'ready';
      row.byteSize = audio.byteSize;
      row.durationMs = audio.durationMs;
      return true;
    }),
    findLive: vi.fn(async (cacheKey: string) => {
      const row = rowsByCacheKey.get(cacheKey);
      return row && !row.retired ? row : undefined;
    }),
    deletePending: vi.fn(async (audioId: string) => {
      deletedPendingIds.push(audioId);
      const row = rowsById.get(audioId);
      if (!row || row.retired || row.state !== 'pending') {
        return false;
      }
      rowsById.delete(audioId);
      if (rowsByCacheKey.get(row.cacheKey)?.id === audioId) {
        rowsByCacheKey.delete(row.cacheKey);
      }
      return true;
    }),
    retirePending: vi.fn(async (audioId: string) => {
      retiredPendingIds.push(audioId);
      const row = rowsById.get(audioId);
      if (!row || row.retired || row.state !== 'pending') {
        return false;
      }
      row.retired = true;
      return true;
    }),
    deleteRetiring: vi.fn(async (audioId: string) => {
      deletedRetiringIds.push(audioId);
      const row = rowsById.get(audioId);
      if (!row || !row.retired) {
        return false;
      }
      rowsById.delete(audioId);
      if (rowsByCacheKey.get(row.cacheKey)?.id === audioId) {
        rowsByCacheKey.delete(row.cacheKey);
      }
      return true;
    }),
  };

  const storage: ObjectStorage = {
    putObject: vi.fn(
      async (key: string, body: Uint8Array, contentType: string, putOptions?: PutObjectOptions) => {
        objects.set(key, {
          body,
          contentType,
          ...(putOptions?.cacheControl !== undefined
            ? { cacheControl: putOptions.cacheControl }
            : {}),
        });
      },
    ),
    deleteObject: vi.fn(async (key: string) => {
      deletedObjects.push(key);
      objects.delete(key);
    }),
  };

  const defaultSynthesize = async (text: string) => ({
    mp3: new Uint8Array([0xff, 0xfb, text.length]),
    durationMs: 1200,
  });

  const synthesizer: SpeechItemSynthesizer = {
    synthesize: vi.fn(async (text: string) => {
      synthesizedTexts.push(text);
      return (options.synthesize ?? defaultSynthesize)(text);
    }),
  };

  const loadSynthesizer: SpeechItemSynthesizerLoader = vi.fn(async () => synthesizer);

  return {
    store,
    storage,
    synthesizer,
    loadSynthesizer,
    rowsByCacheKey,
    rowsById,
    objects,
    deletedObjects,
    deletedPendingIds,
    retiredPendingIds,
    deletedRetiringIds,
    synthesizedTexts,
  };
}

type Harness = ReturnType<typeof createHarness>;

async function runPregen(
  harness: Harness,
  extra: { dryRun?: boolean } = {},
): Promise<{
  summary: VocabularyAudioPregenSummary;
  scans: VocabularyAudioPregenScan[];
  events: VocabularyAudioPregenItemEvent[];
}> {
  const scans: VocabularyAudioPregenScan[] = [];
  const events: VocabularyAudioPregenItemEvent[] = [];
  const summary = await pregenerateVocabularyAudio({
    store: harness.store,
    storage: harness.storage,
    loadSynthesizer: harness.loadSynthesizer,
    version: TEST_VERSION,
    dryRun: extra.dryRun,
    onScan: (scan) => scans.push(scan),
    onProgress: (event) => events.push(event),
  });
  expect(summary.total).toBe(
    summary.synthesized +
      summary.missing +
      summary.skippedReady +
      summary.skippedInvalid +
      summary.failed,
  );
  return { summary, scans, events };
}

function expectedSummary(
  overrides: Partial<VocabularyAudioPregenSummary> & { total: number },
): VocabularyAudioPregenSummary {
  return {
    dryRun: false,
    synthesized: 0,
    missing: 0,
    skippedReady: 0,
    skippedInvalid: 0,
    failed: 0,
    ...overrides,
  };
}

describe('pregenerateVocabularyAudio', () => {
  it('deduplicates across lemmas and examples after whitespace and NFC normalization and uploads MP3s', async () => {
    // "cafe\u0301" (NFD) normalizes to "caf\u00e9" (NFC), matching the first lemma.
    const harness = createHarness({
      texts: [
        '  caf\u00e9  ',
        'resilient',
        'cafe\u0301',
        'The   caf\u00e9\topened   early.',
        'The cafe\u0301 opened early.',
      ],
    });
    const { summary, scans, events } = await runPregen(harness);

    expect(scans).toEqual([{ total: 3, missing: 3, skippedReady: 0, skippedInvalid: 0 }]);
    expect(harness.loadSynthesizer).toHaveBeenCalledTimes(1);
    expect(harness.synthesizedTexts).toEqual([
      'caf\u00e9',
      'resilient',
      'The caf\u00e9 opened early.',
    ]);
    expect(harness.objects.size).toBe(3);
    for (const stored of harness.objects.values()) {
      expect(stored.contentType).toBe(AUDIO_CONTENT_TYPE);
    }
    expect(events).toEqual([
      { index: 1, total: 3, status: 'synthesized', durationMs: 1200 },
      { index: 2, total: 3, status: 'synthesized', durationMs: 1200 },
      { index: 3, total: 3, status: 'synthesized', durationMs: 1200 },
    ]);
    expect(summary).toEqual(expectedSummary({ total: 3, synthesized: 3 }));
  });

  it('counts empty, whitespace-only, and over-300-char texts in skippedInvalid without aborting valid items', async () => {
    const tooLong = 'a'.repeat(SPEECH_TEXT_MAX_LENGTH + 1);
    const exactMax = 'b'.repeat(SPEECH_TEXT_MAX_LENGTH);
    const harness = createHarness({
      texts: ['', '   \n\t  ', tooLong, exactMax, 'anchor'],
      readyTexts: ['anchor'],
    });
    const { summary } = await runPregen(harness);

    expect(harness.synthesizedTexts).toEqual([exactMax]);
    expect(summary).toEqual(
      expectedSummary({ total: 5, synthesized: 1, skippedReady: 1, skippedInvalid: 3 }),
    );
  });

  it('reports scan counts in --dry-run mode without loading the synthesizer or writing DB/storage', async () => {
    const harness = createHarness({
      texts: ['already ready', 'needs audio', '  ', 'needs audio'],
      readyTexts: ['already ready'],
    });
    const { summary, scans, events } = await runPregen(harness, { dryRun: true });

    expect(scans).toEqual([{ total: 3, missing: 1, skippedReady: 1, skippedInvalid: 1 }]);
    expect(summary).toEqual(
      expectedSummary({
        dryRun: true,
        total: 3,
        missing: 1,
        skippedReady: 1,
        skippedInvalid: 1,
      }),
    );
    expect(events).toEqual([]);
    expect(harness.loadSynthesizer).not.toHaveBeenCalled();
    expect(harness.store.claimSpeechRow).not.toHaveBeenCalled();
    expect(harness.store.markReady).not.toHaveBeenCalled();
    expect(harness.store.deletePending).not.toHaveBeenCalled();
    expect(harness.store.retirePending).not.toHaveBeenCalled();
    expect(harness.store.deleteRetiring).not.toHaveBeenCalled();
    expect(harness.storage.putObject).not.toHaveBeenCalled();
    expect(harness.storage.deleteObject).not.toHaveBeenCalled();
  });

  it('skips loading the synthesizer when every candidate is already ready or there are no candidates', async () => {
    const allReady = createHarness({
      texts: ['steady', 'The bridge stood steady.'],
      readyTexts: ['steady', 'The bridge stood steady.'],
    });
    const { summary: readySummary } = await runPregen(allReady);
    expect(readySummary).toEqual(expectedSummary({ total: 2, skippedReady: 2 }));
    expect(allReady.loadSynthesizer).not.toHaveBeenCalled();

    const empty = createHarness({ texts: [] });
    const { summary: emptySummary } = await runPregen(empty);
    expect(emptySummary).toEqual(expectedSummary({ total: 0 }));
    expect(empty.loadSynthesizer).not.toHaveBeenCalled();
    expect(empty.store.findReadyCacheKeys).not.toHaveBeenCalled();
  });

  it('skips synthesis when a concurrent process marks the row ready between scan and claim', async () => {
    const harness = createHarness({ texts: ['raced word', 'normal word'] });
    const racedKey = speechCacheKey('raced word', TEST_VERSION);
    const originalClaim = harness.store.claimSpeechRow;
    harness.store.claimSpeechRow = vi.fn(async (text, version) => {
      if (text === 'raced word') {
        const readyRow: LiveAudioRow = {
          id: '00000000-0000-4000-8000-999999999999',
          objectKey: 'speech/00000000-0000-4000-8000-999999999999.mp3',
          state: 'ready',
          byteSize: 1500,
          durationMs: 700,
        };
        harness.rowsByCacheKey.set(racedKey, { ...readyRow, cacheKey: racedKey });
        return { row: readyRow, created: false };
      }
      return originalClaim(text, version);
    });

    const { summary, events } = await runPregen(harness);

    expect(harness.synthesizedTexts).toEqual(['normal word']);
    expect(events).toEqual([
      { index: 1, total: 2, status: 'skipped_ready' },
      { index: 2, total: 2, status: 'synthesized', durationMs: 1200 },
    ]);
    expect(summary).toEqual(expectedSummary({ total: 2, synthesized: 1, skippedReady: 1 }));
    expect([...harness.objects.values()]).toEqual([
      expect.objectContaining({
        contentType: AUDIO_CONTENT_TYPE,
        cacheControl: IMMUTABLE_AUDIO_CACHE_CONTROL,
      }),
    ]);
  });

  it('handles markReady returning false when the same row became ready without deleting its object', async () => {
    const harness = createHarness({ texts: ['shared pending'] });
    const cacheKey = speechCacheKey('shared pending', TEST_VERSION);
    harness.store.markReady = vi.fn(async (audioId) => {
      const row = harness.rowsById.get(audioId)!;
      row.state = 'ready';
      row.byteSize = 999;
      row.durationMs = 800;
      return false;
    });

    const { summary, events } = await runPregen(harness);

    const live = harness.rowsByCacheKey.get(cacheKey)!;
    expect(harness.deletedObjects).toEqual([]);
    expect(harness.objects.has(live.objectKey)).toBe(true);
    expect(events).toEqual([{ index: 1, total: 1, status: 'skipped_ready' }]);
    expect(summary).toEqual(expectedSummary({ total: 1, skippedReady: 1 }));
  });

  it('deletes the uploaded object and skips when markReady fails because a replacement row is ready', async () => {
    const harness = createHarness({ texts: ['replaced word'] });
    const cacheKey = speechCacheKey('replaced word', TEST_VERSION);
    let claimedObjectKey = '';
    harness.store.markReady = vi.fn(async (audioId) => {
      const oldRow = harness.rowsById.get(audioId)!;
      claimedObjectKey = oldRow.objectKey;
      oldRow.retired = true;
      const replacement: FakeRow = {
        id: '00000000-0000-4000-8000-aaaaaaaaaaaa',
        cacheKey,
        objectKey: 'speech/00000000-0000-4000-8000-aaaaaaaaaaaa.mp3',
        state: 'ready',
        byteSize: 1800,
        durationMs: 1100,
      };
      harness.rowsByCacheKey.set(cacheKey, replacement);
      harness.rowsById.set(replacement.id, replacement);
      return false;
    });

    const { summary, events } = await runPregen(harness);

    expect(harness.deletedObjects).toEqual([claimedObjectKey]);
    expect(events).toEqual([{ index: 1, total: 1, status: 'skipped_ready' }]);
    expect(summary).toEqual(expectedSummary({ total: 1, skippedReady: 1 }));
  });

  it('deletes the uploaded object and records retired failure when row is retired with no live ready row', async () => {
    const harness = createHarness({ texts: ['retired word', 'next word'] });
    let retiredObjectKey = '';
    const originalMarkReady = harness.store.markReady;
    harness.store.markReady = vi.fn(async (audioId, audio) => {
      const row = harness.rowsById.get(audioId)!;
      if (row.cacheKey === speechCacheKey('retired word', TEST_VERSION)) {
        retiredObjectKey = row.objectKey;
        row.retired = true;
        return false;
      }
      return originalMarkReady(audioId, audio);
    });

    const { summary, events } = await runPregen(harness);

    expect(harness.deletedObjects).toEqual([retiredObjectKey]);
    expect(events).toEqual([
      { index: 1, total: 2, status: 'failed', reason: 'retired' },
      { index: 2, total: 2, status: 'synthesized', durationMs: 1200 },
    ]);
    expect(summary).toEqual(expectedSummary({ total: 2, synthesized: 1, failed: 1 }));
  });

  it('classifies tts, encode, generic synthesis, and upload failures, cleans up self-created pending rows safely, and continues', async () => {
    const harness = createHarness({
      texts: ['tts fail', 'encode fail', 'generic fail', 'upload fail', 'succeeds'],
      synthesize: async (text) => {
        if (text === 'tts fail') {
          throw new NarrationError('synthesis', 'ONNX session failed');
        }
        if (text === 'encode fail') {
          throw new NarrationError('encoding', 'lame exited 1');
        }
        if (text === 'generic fail') {
          throw new Error('unexpected crash');
        }
        return { mp3: new Uint8Array([1, 2, 3]), durationMs: 1500 };
      },
    });

    let uploadFailObjectKey = '';
    const originalPut = harness.storage.putObject;
    harness.storage.putObject = vi.fn(async (key, body, contentType) => {
      const uploadRow = harness.rowsByCacheKey.get(speechCacheKey('upload fail', TEST_VERSION));
      if (uploadRow && key === uploadRow.objectKey) {
        uploadFailObjectKey = key;
        // Simulate an ambiguous network/timeout error after S3 already stored the object.
        await originalPut(key, body, contentType);
        throw new Error('S3 timeout after write');
      }
      return originalPut(key, body, contentType);
    });

    const { summary, events } = await runPregen(harness);

    expect(events).toEqual([
      { index: 1, total: 5, status: 'failed', reason: 'tts_error' },
      { index: 2, total: 5, status: 'failed', reason: 'encode_error' },
      { index: 3, total: 5, status: 'failed', reason: 'synthesis_error' },
      { index: 4, total: 5, status: 'failed', reason: 'upload_error' },
      { index: 5, total: 5, status: 'synthesized', durationMs: 1500 },
    ]);
    // Pre-upload synthesis failures delete the pending row directly without touching S3.
    expect(harness.deletedPendingIds).toHaveLength(3);
    // Ambiguous upload failure retires the pending row, deletes the object, then deletes retiring.
    expect(harness.retiredPendingIds).toHaveLength(1);
    expect(harness.deletedObjects).toEqual([uploadFailObjectKey]);
    expect(harness.deletedRetiringIds).toEqual(harness.retiredPendingIds);
    expect(harness.objects.size).toBe(1);
    expect(summary).toEqual(expectedSummary({ total: 5, synthesized: 1, failed: 4 }));
  });

  it('never calls retirePending or deleteObject when synthesis fails before upload is attempted', async () => {
    const harness = createHarness({
      texts: ['synth fails before upload'],
      synthesize: async () => {
        throw new NarrationError('synthesis', 'model failed');
      },
    });

    const { summary, events } = await runPregen(harness);

    expect(events).toEqual([{ index: 1, total: 1, status: 'failed', reason: 'tts_error' }]);
    expect(summary).toEqual(expectedSummary({ total: 1, failed: 1 }));
    expect(harness.deletedPendingIds).toHaveLength(1);
    expect(harness.retiredPendingIds).toEqual([]);
    expect(harness.deletedRetiringIds).toEqual([]);
    expect(harness.deletedObjects).toEqual([]);
    expect(harness.rowsById.size).toBe(0);
  });

  it('executes retirePending -> deleteObject -> deleteRetiring in order on ambiguous putObject error', async () => {
    const harness = createHarness({ texts: ['ambiguous put'] });
    const steps: string[] = [];

    const originalPut = harness.storage.putObject;
    harness.storage.putObject = vi.fn(async (key, body, contentType) => {
      steps.push('putObject');
      await originalPut(key, body, contentType);
      throw new Error('socket hang up');
    });
    const originalRetire = harness.store.retirePending;
    harness.store.retirePending = vi.fn(async (audioId) => {
      steps.push('retirePending');
      return originalRetire(audioId);
    });
    const originalDeleteObj = harness.storage.deleteObject;
    harness.storage.deleteObject = vi.fn(async (key) => {
      steps.push('deleteObject');
      return originalDeleteObj(key);
    });
    const originalDeleteRetiring = harness.store.deleteRetiring;
    harness.store.deleteRetiring = vi.fn(async (audioId) => {
      steps.push('deleteRetiring');
      return originalDeleteRetiring(audioId);
    });

    const { summary, events } = await runPregen(harness);

    expect(events).toEqual([{ index: 1, total: 1, status: 'failed', reason: 'upload_error' }]);
    expect(summary).toEqual(expectedSummary({ total: 1, failed: 1 }));
    expect(steps).toEqual(['putObject', 'retirePending', 'deleteObject', 'deleteRetiring']);
    expect(harness.deletedPendingIds).toEqual([]);
    expect(harness.objects.size).toBe(0);
    expect(harness.rowsById.size).toBe(0);
  });

  it('never deletes the uploaded object when retirePending throws due to a database error', async () => {
    const harness = createHarness({ texts: ['db disconnect after upload', 'next ok'] });
    const disconnectKey = speechCacheKey('db disconnect after upload', TEST_VERSION);
    let disconnectedObjectKey = '';
    const originalMarkReady = harness.store.markReady;
    harness.store.markReady = vi.fn(async (audioId, audio) => {
      const row = harness.rowsById.get(audioId)!;
      if (row.cacheKey === disconnectKey) {
        disconnectedObjectKey = row.objectKey;
        // Even if the commit actually succeeded in Postgres before the connection dropped:
        row.state = 'ready';
        row.byteSize = audio.byteSize;
        row.durationMs = audio.durationMs;
        throw new Error('connection terminated unexpectedly');
      }
      return originalMarkReady(audioId, audio);
    });
    harness.store.retirePending = vi.fn(async () => {
      throw new Error('connection still down');
    });

    const { summary, events } = await runPregen(harness);

    expect(events).toEqual([
      { index: 1, total: 2, status: 'failed', reason: 'db_error' },
      { index: 2, total: 2, status: 'synthesized', durationMs: 1200 },
    ]);
    expect(summary).toEqual(expectedSummary({ total: 2, synthesized: 1, failed: 1 }));
    expect(harness.deletedObjects).toEqual([]);
    expect(harness.deletedRetiringIds).toEqual([]);
    expect(harness.objects.has(disconnectedObjectKey)).toBe(true);
  });

  it('preserves the ready object when retirePending returns false because the row already became ready', async () => {
    const harness = createHarness({ texts: ['already ready on failure'] });
    let uploadedObjectKey = '';
    harness.store.markReady = vi.fn(async (audioId, audio) => {
      const row = harness.rowsById.get(audioId)!;
      uploadedObjectKey = row.objectKey;
      row.state = 'ready';
      row.byteSize = audio.byteSize;
      row.durationMs = audio.durationMs;
      throw new Error('connection reset after commit');
    });

    const { summary } = await runPregen(harness);

    expect(summary).toEqual(expectedSummary({ total: 1, failed: 1 }));
    expect(harness.retiredPendingIds).toHaveLength(1);
    expect(harness.deletedObjects).toEqual([]);
    expect(harness.deletedRetiringIds).toEqual([]);
    expect(harness.objects.has(uploadedObjectKey)).toBe(true);
  });

  it('never deletes a pre-existing concurrent pending row on failure and only deletes uploaded objects if retired', async () => {
    const harness = createHarness({
      texts: ['concurrent synth fail', 'concurrent mark fail live', 'concurrent mark fail retired'],
      synthesize: async (text) => {
        if (text === 'concurrent synth fail') {
          throw new NarrationError('synthesis', 'model failed');
        }
        return { mp3: new Uint8Array([4, 5, 6]), durationMs: 1000 };
      },
    });

    const preExisting = new Map<string, FakeRow>();
    for (const [idx, text] of [
      'concurrent synth fail',
      'concurrent mark fail live',
      'concurrent mark fail retired',
    ].entries()) {
      const id = `00000000-0000-4000-8000-bbbbbbbbbb0${idx + 1}`;
      const cacheKey = speechCacheKey(text, TEST_VERSION);
      const row: FakeRow = {
        id,
        cacheKey,
        objectKey: `speech/${id}.mp3`,
        state: 'pending',
        byteSize: null,
        durationMs: null,
      };
      harness.rowsByCacheKey.set(cacheKey, row);
      harness.rowsById.set(id, row);
      preExisting.set(text, row);
    }

    harness.store.markReady = vi.fn(async (audioId) => {
      if (audioId === preExisting.get('concurrent mark fail retired')!.id) {
        harness.rowsById.get(audioId)!.retired = true;
      }
      throw new Error('DB transient error');
    });

    const { summary, events } = await runPregen(harness);

    expect(harness.deletedPendingIds).toEqual([]);
    expect(harness.retiredPendingIds).toEqual([]);
    expect(harness.deletedRetiringIds).toEqual([]);
    expect(harness.deletedObjects).toEqual([
      preExisting.get('concurrent mark fail retired')!.objectKey,
    ]);
    expect(harness.objects.has(preExisting.get('concurrent mark fail live')!.objectKey)).toBe(true);
    expect(events).toEqual([
      { index: 1, total: 3, status: 'failed', reason: 'tts_error' },
      { index: 2, total: 3, status: 'failed', reason: 'db_error' },
      { index: 3, total: 3, status: 'failed', reason: 'db_error' },
    ]);
    expect(summary).toEqual(expectedSummary({ total: 3, failed: 3 }));
  });

  it('keeps the retiring row when deleteObject throws after retiring so scheduled cleanup can retry', async () => {
    const harness = createHarness({ texts: ['mark throws', 'recovers'] });
    const markThrowsKey = speechCacheKey('mark throws', TEST_VERSION);
    let failedRowKey = '';
    let failedRowId = '';
    const originalMarkReady = harness.store.markReady;
    harness.store.markReady = vi.fn(async (audioId, audio) => {
      const row = harness.rowsById.get(audioId)!;
      if (row.cacheKey === markThrowsKey) {
        failedRowKey = row.objectKey;
        failedRowId = row.id;
        throw new Error('connection reset');
      }
      return originalMarkReady(audioId, audio);
    });
    harness.storage.deleteObject = vi.fn(async (key) => {
      harness.deletedObjects.push(key);
      throw new Error('S3 delete error');
    });

    const { summary } = await runPregen(harness);

    expect(harness.deletedPendingIds).toEqual([]);
    expect(harness.retiredPendingIds).toEqual([failedRowId]);
    expect(harness.deletedObjects).toEqual([failedRowKey]);
    expect(harness.deletedRetiringIds).toEqual([]);
    expect(harness.rowsById.get(failedRowId)?.retired).toBe(true);
    expect(summary).toEqual(expectedSummary({ total: 2, synthesized: 1, failed: 1 }));
  });

  it('records db_error and continues if claimSpeechRow throws on one candidate', async () => {
    const harness = createHarness({ texts: ['claim throws', 'ok word'] });
    const originalClaim = harness.store.claimSpeechRow;
    harness.store.claimSpeechRow = vi.fn(async (text, version) => {
      if (text === 'claim throws') {
        throw new Error('retired mid-claim');
      }
      return originalClaim(text, version);
    });

    const { summary, events } = await runPregen(harness);

    expect(events).toEqual([
      { index: 1, total: 2, status: 'failed', reason: 'db_error' },
      { index: 2, total: 2, status: 'synthesized', durationMs: 1200 },
    ]);
    expect(summary).toEqual(expectedSummary({ total: 2, synthesized: 1, failed: 1 }));
  });
});

describe('createLocalSpeechItemSynthesizer', () => {
  it('narrates a single text with zero gap and returns the encoded MP3 bytes and duration', async () => {
    const engine: SpeechEngine = {
      sampleRate: 24_000,
      synthesize: vi.fn(async () => new Float32Array(12_000)),
    };
    const expectedMp3 = new Uint8Array([0x49, 0x44, 0x33, 0x03]);
    const encoder: Mp3Encoder = vi.fn(async () => expectedMp3);

    const synthesizer = createLocalSpeechItemSynthesizer(engine, encoder);
    const result = await synthesizer.synthesize('ephemeral');

    expect(engine.synthesize).toHaveBeenCalledWith('ephemeral');
    expect(encoder).toHaveBeenCalledWith(expect.any(Uint8Array), 24_000);
    expect(result).toEqual({ mp3: expectedMp3, durationMs: 500 });
  });
});

// Integration tests for speech audio row claiming and state-guarded audio row cleanup against
// real PostgreSQL (.docs/design/rules.md, 朗读和存储上限): verifies first-claim insertion,
// idempotent re-claims for pending/ready rows, concurrent conflict resolution, re-claiming after
// retirement, and state-guarded deletion/retirement of pending and retiring rows.
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase, getDatabase } from '../../../lib/db/client.ts';
import {
  deletePendingAudio,
  deleteRetiringAudioRow,
  findReadyAudioByCacheKeys,
  markAudioReady,
  retirePendingAudioRow,
  type AudioVersion,
} from './audio-rows.ts';
import { audioAssets } from './schema.ts';
import { claimSpeechAudioRow, speechCacheKey } from './speech-audio.ts';

const db = getDatabase();
const version: AudioVersion = {
  voice: 'F1',
  modelRevision: 'c'.repeat(40),
  encoding: 'mp3-mono-32k-audio-rows-test',
};
const createdCacheKeys: string[] = [];

function uniqueSpeechText(): string {
  const text = `audio-row-claim-${randomUUID()}`;
  createdCacheKeys.push(speechCacheKey(text, version));
  return text;
}

afterAll(async () => {
  try {
    if (createdCacheKeys.length > 0) {
      await db.delete(audioAssets).where(inArray(audioAssets.cacheKey, createdCacheKeys));
    }
  } finally {
    await closeDatabase();
  }
});

describe('claimSpeechAudioRow', () => {
  it('inserts a pending row on first claim and reuses it while pending or ready', async () => {
    const text = uniqueSpeechText();

    const first = await claimSpeechAudioRow(db, text, version);
    expect(first.created).toBe(true);
    expect(first.row).toMatchObject({
      state: 'pending',
      byteSize: null,
      durationMs: null,
      objectKey: `speech/${first.row.id}.mp3`,
    });

    const whilePending = await claimSpeechAudioRow(db, text, version);
    expect(whilePending).toEqual({ row: first.row, created: false });

    const marked = await markAudioReady(db, first.row.id, { byteSize: 4096, durationMs: 1250 });
    expect(marked).toBe(true);

    const whileReady = await claimSpeechAudioRow(db, text, version);
    expect(whileReady).toEqual({
      created: false,
      row: {
        id: first.row.id,
        objectKey: first.row.objectKey,
        state: 'ready',
        byteSize: 4096,
        durationMs: 1250,
      },
    });
  });

  it('resolves concurrent first claims so exactly one caller creates the row', async () => {
    const text = uniqueSpeechText();

    const claims = await Promise.all(
      Array.from({ length: 4 }, () => claimSpeechAudioRow(db, text, version)),
    );

    const winners = claims.filter((claim) => claim.created);
    const followers = claims.filter((claim) => !claim.created);
    expect(winners).toHaveLength(1);
    expect(followers).toHaveLength(3);
    const sharedId = winners[0].row.id;
    const sharedObjectKey = winners[0].row.objectKey;
    for (const claim of claims) {
      expect(claim.row.id).toBe(sharedId);
      expect(claim.row.objectKey).toBe(sharedObjectKey);
      expect(claim.row.state).toBe('pending');
    }
  });

  it('inserts a fresh row with a new ID and object key once the previous row is retiring', async () => {
    const text = uniqueSpeechText();

    const first = await claimSpeechAudioRow(db, text, version);
    expect(first.created).toBe(true);
    await markAudioReady(db, first.row.id, { byteSize: 2048, durationMs: 800 });

    await db.update(audioAssets).set({ state: 'retiring' }).where(eq(audioAssets.id, first.row.id));

    const replacement = await claimSpeechAudioRow(db, text, version);
    expect(replacement.created).toBe(true);
    expect(replacement.row.id).not.toBe(first.row.id);
    expect(replacement.row.objectKey).toBe(`speech/${replacement.row.id}.mp3`);
    expect(replacement.row.objectKey).not.toBe(first.row.objectKey);
    expect(replacement.row.state).toBe('pending');
  });
});

describe('deletePendingAudio', () => {
  it('deletes a pending row and returns false when the row does not exist', async () => {
    const text = uniqueSpeechText();
    const { row } = await claimSpeechAudioRow(db, text, version);

    expect(await deletePendingAudio(db, row.id)).toBe(true);
    expect(await deletePendingAudio(db, row.id)).toBe(false);

    const remaining = await db
      .select({ id: audioAssets.id })
      .from(audioAssets)
      .where(eq(audioAssets.id, row.id));
    expect(remaining).toEqual([]);
  });

  it('leaves ready and retiring rows untouched', async () => {
    const readyClaim = await claimSpeechAudioRow(db, uniqueSpeechText(), version);
    await markAudioReady(db, readyClaim.row.id, { byteSize: 3072, durationMs: 950 });

    const retiringClaim = await claimSpeechAudioRow(db, uniqueSpeechText(), version);
    await db
      .update(audioAssets)
      .set({ state: 'retiring' })
      .where(eq(audioAssets.id, retiringClaim.row.id));

    expect(await deletePendingAudio(db, readyClaim.row.id)).toBe(false);
    expect(await deletePendingAudio(db, retiringClaim.row.id)).toBe(false);

    const [readyRow] = await db
      .select({ state: audioAssets.state })
      .from(audioAssets)
      .where(eq(audioAssets.id, readyClaim.row.id));
    const [retiringRow] = await db
      .select({ state: audioAssets.state })
      .from(audioAssets)
      .where(eq(audioAssets.id, retiringClaim.row.id));
    expect(readyRow).toEqual({ state: 'ready' });
    expect(retiringRow).toEqual({ state: 'retiring' });
  });
});

describe('retirePendingAudioRow and deleteRetiringAudioRow', () => {
  it('retires only pending rows and leaves ready or already retiring rows untouched', async () => {
    const pendingClaim = await claimSpeechAudioRow(db, uniqueSpeechText(), version);
    const readyClaim = await claimSpeechAudioRow(db, uniqueSpeechText(), version);
    await markAudioReady(db, readyClaim.row.id, { byteSize: 3072, durationMs: 950 });

    expect(await retirePendingAudioRow(db, pendingClaim.row.id)).toBe(true);
    expect(await retirePendingAudioRow(db, pendingClaim.row.id)).toBe(false);
    expect(await retirePendingAudioRow(db, readyClaim.row.id)).toBe(false);
    expect(await retirePendingAudioRow(db, randomUUID())).toBe(false);

    const [retiredRow] = await db
      .select({ state: audioAssets.state })
      .from(audioAssets)
      .where(eq(audioAssets.id, pendingClaim.row.id));
    const [readyRow] = await db
      .select({ state: audioAssets.state })
      .from(audioAssets)
      .where(eq(audioAssets.id, readyClaim.row.id));
    expect(retiredRow).toEqual({ state: 'retiring' });
    expect(readyRow).toEqual({ state: 'ready' });
  });

  it('deletes only retiring rows and leaves pending and ready rows untouched', async () => {
    const pendingClaim = await claimSpeechAudioRow(db, uniqueSpeechText(), version);
    const readyClaim = await claimSpeechAudioRow(db, uniqueSpeechText(), version);
    await markAudioReady(db, readyClaim.row.id, { byteSize: 2048, durationMs: 650 });
    const retiringClaim = await claimSpeechAudioRow(db, uniqueSpeechText(), version);
    expect(await retirePendingAudioRow(db, retiringClaim.row.id)).toBe(true);

    expect(await deleteRetiringAudioRow(db, pendingClaim.row.id)).toBe(false);
    expect(await deleteRetiringAudioRow(db, readyClaim.row.id)).toBe(false);
    expect(await deleteRetiringAudioRow(db, retiringClaim.row.id)).toBe(true);
    expect(await deleteRetiringAudioRow(db, retiringClaim.row.id)).toBe(false);

    const [pendingRow] = await db
      .select({ state: audioAssets.state })
      .from(audioAssets)
      .where(eq(audioAssets.id, pendingClaim.row.id));
    const [readyRow] = await db
      .select({ state: audioAssets.state })
      .from(audioAssets)
      .where(eq(audioAssets.id, readyClaim.row.id));
    const deletedRows = await db
      .select({ id: audioAssets.id })
      .from(audioAssets)
      .where(eq(audioAssets.id, retiringClaim.row.id));
    expect(pendingRow).toEqual({ state: 'pending' });
    expect(readyRow).toEqual({ state: 'ready' });
    expect(deletedRows).toEqual([]);
  });
});

describe('findReadyAudioByCacheKeys', () => {
  it('returns an empty map immediately for empty input', async () => {
    expect(await findReadyAudioByCacheKeys(db, [])).toEqual(new Map());
  });

  it('returns only ready rows for the requested cache keys, excluding pending, retiring and unknown keys', async () => {
    const readyA = uniqueSpeechText();
    const readyB = uniqueSpeechText();
    const pendingText = uniqueSpeechText();
    const retiringText = uniqueSpeechText();
    const missingText = uniqueSpeechText();

    const claimA = await claimSpeechAudioRow(db, readyA, version);
    await markAudioReady(db, claimA.row.id, { byteSize: 2048, durationMs: 740 });
    const claimB = await claimSpeechAudioRow(db, readyB, version);
    await markAudioReady(db, claimB.row.id, { byteSize: 4096, durationMs: 1620 });
    await claimSpeechAudioRow(db, pendingText, version);
    const claimRetiring = await claimSpeechAudioRow(db, retiringText, version);
    await markAudioReady(db, claimRetiring.row.id, { byteSize: 1024, durationMs: 410 });
    await db
      .update(audioAssets)
      .set({ state: 'retiring' })
      .where(eq(audioAssets.id, claimRetiring.row.id));

    const keyA = speechCacheKey(readyA, version);
    const keyB = speechCacheKey(readyB, version);
    const keyPending = speechCacheKey(pendingText, version);
    const keyRetiring = speechCacheKey(retiringText, version);
    const keyMissing = speechCacheKey(missingText, version);

    const found = await findReadyAudioByCacheKeys(db, [
      keyA,
      keyA,
      keyB,
      keyPending,
      keyRetiring,
      keyMissing,
    ]);

    expect([...found.keys()].sort()).toEqual([keyA, keyB].sort());
    expect(found.get(keyA)).toEqual({
      id: claimA.row.id,
      cacheKey: keyA,
      objectKey: claimA.row.objectKey,
      byteSize: 2048,
      durationMs: 740,
    });
    expect(found.get(keyB)).toEqual({
      id: claimB.row.id,
      cacheKey: keyB,
      objectKey: claimB.row.objectKey,
      byteSize: 4096,
      durationMs: 1620,
    });
  });
});

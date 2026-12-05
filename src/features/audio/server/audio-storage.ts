// What the storage cap reads on the audio rows (.docs/design/rules.md, 朗读和存储上限). The stored
// size counts every row that still has an object: `ready` rows, and `retiring` rows until their
// object is gone.
import { inArray, sql } from 'drizzle-orm';
import type { Executor } from '../../../lib/db/client.ts';
import { audioAssets } from './schema.ts';

/** Bytes the bucket holds for the audio rows. */
export async function storedAudioBytes(executor: Executor): Promise<number> {
  const [row] = await executor
    .select({ total: sql<string>`coalesce(sum(${audioAssets.byteSize}), 0)` })
    .from(audioAssets)
    .where(inArray(audioAssets.state, ['ready', 'retiring']));
  return Number(row.total);
}

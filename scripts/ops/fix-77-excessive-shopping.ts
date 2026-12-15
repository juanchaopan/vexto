// One-off ops script for #77: correct the Staging vocabulary card "excess shopping" to
// "excessive shopping" (including its matching example sentence, target_ranges, and content_hash)
// inside a single transaction while preserving review_progress untouched.
//
// Usage:
//   NEON_CLI_VERSION=9.9.3 node scripts/ops/fix-77-excessive-shopping.ts [--apply]
//
// Runs in dry-run mode unless --apply is passed. Never prints credentials or member emails.
import path from 'node:path';
import postgres from 'postgres';
import {
  acceptedFormsWith,
  findTargetRanges,
} from '../../src/features/lookup/domain/explanation.ts';
import { lemmaKey } from '../../src/features/lookup/domain/lookup-entry.ts';
import { sha256Hex } from '../../src/lib/digest.ts';
import { fetchNeonDatabaseUrl, readNeonTargetsFile } from '../lib/local-import-cli.ts';
import { neonTarget } from '../lib/neon-targets.ts';
import { repoRoot } from '../lib/node-tools.ts';

const TARGET_NAME = 'staging';
const TARGET_CARD_ID = 'dba250dd-cbec-430a-8f9c-999e765d1c0f';
const OLD_LEMMA = 'excess shopping';
const NEW_LEMMA = 'excessive shopping';
const OLD_PATTERN = /\bexcess shopping\b/giu;

type CardRow = {
  id: string;
  owner_id: string;
  lemma: string;
  lemma_key: string;
  pos: string;
  meaning_zh: string;
  accepted_forms: string[];
  updated_at: Date;
};

type ExampleRow = {
  id: string;
  position: number;
  text: string;
  target_ranges: [number, number][];
  content_hash: string;
};

type ProgressRow = {
  mode: string;
  round: number;
  due_at: Date | null;
};

function serializeProgress(rows: readonly ProgressRow[]): string {
  return JSON.stringify(
    rows.map((row) => ({
      mode: row.mode,
      round: row.round,
      dueAt: row.due_at ? row.due_at.toISOString() : null,
    })),
  );
}

const apply = process.argv.includes('--apply');
const targets = readNeonTargetsFile(
  path.join(repoRoot, 'scripts', 'neon-targets.json'),
  (message) => new Error(message),
);
const target = neonTarget(targets, TARGET_NAME);
const connectionString = await fetchNeonDatabaseUrl(
  process.env.NEON_CLI_VERSION,
  target,
  TARGET_NAME,
  (message) => new Error(message),
);

const sql = postgres(connectionString, {
  max: 1,
  onnotice: () => {},
  connection: { application_name: 'vexto-ops-77-fix-excessive-shopping' },
});

const newLemmaKey = lemmaKey(NEW_LEMMA);
const newAcceptedForms = acceptedFormsWith(NEW_LEMMA, []);

try {
  const result = await sql.begin(async (tx) => {
    const cards = await tx.unsafe<CardRow[]>(
      'SELECT id, owner_id, lemma, lemma_key, pos, meaning_zh, accepted_forms, updated_at ' +
        'FROM vocabulary_cards WHERE id = $1 FOR UPDATE',
      [TARGET_CARD_ID],
    );
    const card = cards[0];
    if (!card) {
      throw new Error(`Target card ${TARGET_CARD_ID} not found.`);
    }
    if (card.lemma_key !== lemmaKey(OLD_LEMMA)) {
      throw new Error(`Unexpected lemma_key on target card: ${card.lemma_key}`);
    }

    const conflicts = await tx.unsafe<{ id: string }[]>(
      'SELECT id FROM vocabulary_cards WHERE owner_id = $1 AND lemma_key = $2 AND id <> $3',
      [card.owner_id, newLemmaKey, card.id],
    );
    if (conflicts.length > 0) {
      throw new Error(
        `Owner already has ${conflicts.length} card(s) with lemma_key=${newLemmaKey}.`,
      );
    }

    const examples = await tx.unsafe<ExampleRow[]>(
      'SELECT id, position, text, target_ranges, content_hash ' +
        'FROM vocabulary_examples WHERE card_id = $1 ORDER BY position, id FOR UPDATE',
      [card.id],
    );

    const progressBefore = await tx.unsafe<ProgressRow[]>(
      'SELECT mode, round, due_at FROM review_progress WHERE card_id = $1 ORDER BY mode',
      [card.id],
    );

    const plannedExamples = examples.map((example) => {
      const updatedText = example.text.replace(OLD_PATTERN, NEW_LEMMA);
      const targetRanges = findTargetRanges(updatedText, newAcceptedForms);
      if (targetRanges.length === 0) {
        throw new Error(`No target range found in updated example ${example.id}.`);
      }
      return {
        id: example.id,
        position: example.position,
        changed: updatedText !== example.text,
        beforeText: example.text,
        afterText: updatedText,
        beforeRanges: example.target_ranges,
        afterRanges: targetRanges,
        beforeHash: example.content_hash,
        afterHash: sha256Hex(updatedText),
      };
    });

    if (!apply) {
      return {
        mode: 'dry-run',
        cardId: card.id,
        lemma: { before: card.lemma, after: NEW_LEMMA },
        lemmaKey: { before: card.lemma_key, after: newLemmaKey },
        acceptedForms: { before: card.accepted_forms, after: newAcceptedForms },
        examples: plannedExamples,
        reviewProgressPreserved: JSON.parse(serializeProgress(progressBefore)) as unknown,
      };
    }

    await tx.unsafe(
      'UPDATE vocabulary_cards ' +
        "SET lemma = $1, lemma_key = $2, accepted_forms = $3::text[], updated_at = date_trunc('milliseconds', now()) " +
        'WHERE id = $4',
      [NEW_LEMMA, newLemmaKey, newAcceptedForms, card.id],
    );

    for (const ex of plannedExamples) {
      await tx.unsafe(
        'UPDATE vocabulary_examples ' +
          'SET text = $1, target_ranges = $2::text::jsonb, content_hash = $3 ' +
          'WHERE id = $4',
        [ex.afterText, JSON.stringify(ex.afterRanges), ex.afterHash, ex.id],
      );
    }

    const progressAfter = await tx.unsafe<ProgressRow[]>(
      'SELECT mode, round, due_at FROM review_progress WHERE card_id = $1 ORDER BY mode',
      [card.id],
    );
    if (serializeProgress(progressBefore) !== serializeProgress(progressAfter)) {
      throw new Error('review_progress changed unexpectedly; aborting transaction.');
    }

    const [updatedCard] = await tx.unsafe<CardRow[]>(
      'SELECT id, owner_id, lemma, lemma_key, pos, meaning_zh, accepted_forms, updated_at ' +
        'FROM vocabulary_cards WHERE id = $1',
      [card.id],
    );
    const updatedExamples = await tx.unsafe<ExampleRow[]>(
      'SELECT id, position, text, target_ranges, content_hash ' +
        'FROM vocabulary_examples WHERE card_id = $1 ORDER BY position, id',
      [card.id],
    );

    return {
      mode: 'applied',
      card: {
        id: updatedCard.id,
        lemma: updatedCard.lemma,
        lemmaKey: updatedCard.lemma_key,
        pos: updatedCard.pos,
        meaningZh: updatedCard.meaning_zh,
        acceptedForms: updatedCard.accepted_forms,
        updatedAt: updatedCard.updated_at.toISOString(),
      },
      examples: updatedExamples,
      reviewProgress: JSON.parse(serializeProgress(progressAfter)) as unknown,
    };
  });

  console.log(JSON.stringify(result, null, 2));
} finally {
  await sql.end({ timeout: 5 }).catch(() => undefined);
}

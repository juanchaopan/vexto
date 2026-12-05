// Ordered registry of tracked TypeScript data migrations executed by scripts/migrate.ts after
// drizzle-kit SQL migrations. Merged entries are append-only and never modified in place.
import type { DataMigration } from './runner.ts';

export const dataMigrations: readonly DataMigration[] = [];

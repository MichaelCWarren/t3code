// Upstream owns the ids in effect_sql_migrations, and a shared id stops startup. Fork-only schema
// changes record in their own table with their own numbering.
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import ForkMigration0001 from "./MigrationsFork/001_RuntimeStartApprovals.ts";
import ForkMigration0002 from "./MigrationsFork/002_RuntimeApprovalFingerprintsAndStops.ts";

const FORK_MIGRATIONS_TABLE = "fork_sql_migrations";

const forkMigrationEntries = [
  [1, "RuntimeStartApprovals", ForkMigration0001],
  [2, "RuntimeApprovalFingerprintsAndStops", ForkMigration0002],
] as const;

export const forkMigrationManifest = forkMigrationEntries.map(([id, name]) => [id, name] as const);

const MOVED_FORK_MIGRATION = { upstreamId: 134, name: "RuntimeStartApprovals", forkId: 1 } as const;

export const isMovedForkMigration = (id: number, name: string): boolean =>
  id === MOVED_FORK_MIGRATION.upstreamId && name === MOVED_FORK_MIGRATION.name;

const latestForkMigrationId = Math.max(...forkMigrationEntries.map(([id]) => id));

const tableExists = Effect.fn("MigrationsFork.tableExists")(function* (table: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${table}`;
  return rows.length > 0;
});

const hasMovedRow = Effect.fn("MigrationsFork.hasMovedRow")(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* tableExists("effect_sql_migrations"))) return false;
  const rows = yield* sql`
    SELECT 1 FROM effect_sql_migrations
    WHERE migration_id = ${MOVED_FORK_MIGRATION.upstreamId} AND name = ${MOVED_FORK_MIGRATION.name}
  `;
  return rows.length > 0;
});

const latestRecordedForkId = Effect.fn("MigrationsFork.latestRecordedForkId")(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* tableExists(FORK_MIGRATIONS_TABLE))) return 0;
  const rows = yield* sql<{
    readonly id: number | null;
  }>`SELECT MAX(migration_id) AS id FROM fork_sql_migrations`;
  return rows[0]?.id ?? 0;
});

export const reconcileForkMigrationLedger = Effect.fn("reconcileForkMigrationLedger")(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* hasMovedRow())) return [];
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        CREATE TABLE IF NOT EXISTS fork_sql_migrations (
          migration_id integer PRIMARY KEY NOT NULL,
          created_at datetime NOT NULL DEFAULT current_timestamp,
          name VARCHAR(255) NOT NULL
        )
      `;
      yield* sql`
        INSERT OR IGNORE INTO fork_sql_migrations (migration_id, created_at, name)
        SELECT ${MOVED_FORK_MIGRATION.forkId}, created_at, name
        FROM effect_sql_migrations
        WHERE migration_id = ${MOVED_FORK_MIGRATION.upstreamId}
          AND name = ${MOVED_FORK_MIGRATION.name}
      `;
      yield* sql`
        DELETE FROM effect_sql_migrations
        WHERE migration_id = ${MOVED_FORK_MIGRATION.upstreamId}
          AND name = ${MOVED_FORK_MIGRATION.name}
      `;
      return [[MOVED_FORK_MIGRATION.forkId, MOVED_FORK_MIGRATION.name]] as Array<
        readonly [number, string]
      >;
    }),
  );
});

export const hasPendingForkMigrations = Effect.fn("hasPendingForkMigrations")(function* () {
  if (yield* hasMovedRow()) return true;
  return (yield* latestRecordedForkId()) < latestForkMigrationId;
});

const runForkLedger = Migrator.make({});

export const runForkMigrations = Effect.fn("runForkMigrations")(function* () {
  if ((yield* latestRecordedForkId()) >= latestForkMigrationId) {
    return [] as Array<readonly [id: number, name: string]>;
  }
  return yield* runForkLedger({
    loader: Migrator.fromRecord(
      Object.fromEntries(
        forkMigrationEntries.map(([id, name, migration]) => [`${id}_${name}`, migration]),
      ),
    ),
    table: FORK_MIGRATIONS_TABLE,
  });
});

import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { runServicePreflight } from "../cloud/servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import { databaseMigrationHead } from "./databaseMigrationHead.ts";
import {
  BUILD_MIGRATION_HEAD,
  checkMigrations,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";
import {
  forkMigrationManifest,
  hasPendingForkMigrations,
  reconcileForkMigrationLedger,
} from "./MigrationsFork.ts";
import RuntimeStartApprovals from "./MigrationsFork/001_RuntimeStartApprovals.ts";

const history = (table: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM ${sql(table)} ORDER BY migration_id
    `;
    return rows.map((row) => [row.migration_id, row.name] as const);
  });

const memoryDatabase = NodeSqliteClient.layer({ filename: ":memory:" });

// Fork builds before the move recorded RuntimeStartApprovals at 134, on top of upstream's 133.
const MOVED_ID = 134;

const oldForkDatabase = (createdAt: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: MOVED_ID - 1 });
    yield* RuntimeStartApprovals;
    yield* sql`
      INSERT INTO effect_sql_migrations (migration_id, created_at, name)
      VALUES (${MOVED_ID}, ${createdAt}, 'RuntimeStartApprovals')
    `;
  });

it.effect("registers every fork migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "MigrationsFork");
    const files = (yield* fs.readDirectory(dir))
      .flatMap((name) => {
        const match = /^(\d+)_(\w+)\.ts$/.exec(name);
        return match ? [[Number(match[1]), match[2]] as const] : [];
      })
      .toSorted(([a], [b]) => a - b);
    assert.deepStrictEqual(files, forkMigrationManifest);
    assert.deepStrictEqual(
      files.map(([id]) => id),
      files.map((_, index) => index + 1),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("migrates a fresh database into both ledgers", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();

    assert.deepStrictEqual(yield* history("effect_sql_migrations"), migrationManifest);
    assert.strictEqual(Math.max(...migrationManifest.map(([id]) => id)), BUILD_MIGRATION_HEAD);
    assert.deepStrictEqual(yield* history("fork_sql_migrations"), forkMigrationManifest);
    const tables = yield* sql`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runtime_start_approvals'
    `;
    assert.strictEqual(tables.length, 1);
    assert.strictEqual((yield* checkMigrations()).latest, BUILD_MIGRATION_HEAD);
    assert.isFalse(yield* hasPendingForkMigrations());

    yield* sql`PRAGMA query_only = ON`;
    assert.deepStrictEqual(yield* runMigrations(), []);
  }).pipe(Effect.provide(memoryDatabase)),
);

it.effect("moves a fork database's recorded 134 into the fork ledger", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* oldForkDatabase("2026-01-02 03:04:05");
    yield* sql`
      INSERT INTO runtime_start_approvals (project_id, runtime_id, approved_at)
      VALUES ('project-1', 'runtime-1', '2026-01-02')
    `;

    assert.strictEqual((yield* checkMigrations()).latest, MOVED_ID - 1);
    assert.isTrue(yield* hasPendingForkMigrations());
    yield* runMigrations();

    assert.deepStrictEqual(yield* history("effect_sql_migrations"), migrationManifest);
    assert.deepStrictEqual(yield* history("fork_sql_migrations"), forkMigrationManifest);
    const forkRows = yield* sql<{ readonly created_at: string }>`
      SELECT created_at FROM fork_sql_migrations
    `;
    assert.strictEqual(forkRows[0]?.created_at, "2026-01-02 03:04:05");
    const approvals = yield* sql`SELECT project_id FROM runtime_start_approvals`;
    assert.strictEqual(approvals.length, 1);
    assert.deepStrictEqual(yield* runMigrations(), []);
  }).pipe(Effect.provide(memoryDatabase)),
);

it.effect("tolerates both ledgers holding the moved migration", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* oldForkDatabase("2026-01-02 03:04:05");
    yield* sql`
      CREATE TABLE fork_sql_migrations (
        migration_id INTEGER PRIMARY KEY NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        name VARCHAR(255) NOT NULL
      )
    `;
    yield* sql`
      INSERT INTO fork_sql_migrations (migration_id, name) VALUES (1, 'RuntimeStartApprovals')
    `;

    yield* runMigrations();

    assert.deepStrictEqual(yield* history("effect_sql_migrations"), migrationManifest);
    assert.deepStrictEqual(yield* history("fork_sql_migrations"), forkMigrationManifest);
  }).pipe(Effect.provide(memoryDatabase)),
);

it.effect("leaves another migration recorded at 134 alone", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* sql`
      UPDATE effect_sql_migrations SET name = 'SomeUpstreamMigration' WHERE migration_id = 134
    `;

    assert.deepStrictEqual(yield* reconcileForkMigrationLedger(), []);

    const rows = yield* history("effect_sql_migrations");
    assert.deepStrictEqual(
      rows.find(([id]) => id === MOVED_ID),
      [MOVED_ID, "SomeUpstreamMigration"],
    );
  }).pipe(Effect.provide(memoryDatabase)),
);

it.layer(NodeServices.layer)("fork ledger mirror", (it) => {
  it.effect("preflight and the reported head ignore the moved row", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databasePath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-ledger-" }),
        "state.sqlite",
      );
      const db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
      const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest) if (id < MOVED_ID) insert.run(id, name);
      insert.run(MOVED_ID, "RuntimeStartApprovals");
      const preflight = () =>
        runServicePreflight({ databasePath, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL });

      assert.strictEqual(preflight().status, "ready");
      assert.strictEqual(databaseMigrationHead(databasePath), BUILD_MIGRATION_HEAD);

      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = 134").run(
        "FromNightly",
      );
      const blocked = preflight();
      assert.strictEqual(blocked.status, "blocked");
      assert.include(
        blocked.status === "blocked" ? blocked.reason : "",
        "134_RefreshLinkLabelSearchText",
      );
      db.close();
    }),
  );
});

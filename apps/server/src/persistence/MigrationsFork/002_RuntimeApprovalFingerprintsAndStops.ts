import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(runtime_start_approvals)`;
  if (!columns.some((column) => column.name === "fingerprint")) {
    yield* sql`ALTER TABLE runtime_start_approvals ADD COLUMN fingerprint TEXT`;
  }
  yield* sql`
    CREATE TABLE IF NOT EXISTS runtime_stops (
      project_id TEXT NOT NULL,
      runtime_id TEXT NOT NULL,
      stopped_by TEXT NOT NULL,
      stopped_at TEXT NOT NULL,
      PRIMARY KEY (project_id, runtime_id)
    )
  `;
});

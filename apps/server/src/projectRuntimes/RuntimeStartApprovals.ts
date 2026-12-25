import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectRuntimeConfig } from "@t3tools/contracts/projectRuntimes";
import { RuntimeStoppedBy } from "@t3tools/contracts/projectRuntimeState";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

/**
 * An approval is of a runtime's definition: its commands and its detected definition files.
 * T3 Code starts a runtime on its own only while a person's approval matches the current
 * definition, and never after an explicit Stop. Only the client RPCs a person's session calls
 * record an approval or clear a person's Stop.
 */
export class RuntimeStartApprovals extends Context.Service<
  RuntimeStartApprovals,
  {
    readonly approval: (input: {
      readonly projectId: ProjectId;
      readonly runtimeId: string;
      readonly runtime: ProjectRuntimeConfig;
      readonly projectRoot: string;
      readonly detectPath: string | undefined;
    }) => Effect.Effect<"approved" | "changed" | "missing">;
    readonly stoppedBy: (input: {
      readonly projectId: ProjectId;
      readonly runtimeId: string;
    }) => Effect.Effect<RuntimeStoppedBy | undefined>;
    readonly recordStop: (input: {
      readonly projectId: ProjectId;
      readonly runtimeId: string;
      readonly by: RuntimeStoppedBy;
    }) => Effect.Effect<void>;
    /** Deletes only an agent's stop. A person's stop stays. */
    readonly clearAgentStop: (input: {
      readonly projectId: ProjectId;
      readonly runtimeId: string;
    }) => Effect.Effect<void>;
    readonly fingerprint: (input: {
      readonly runtime: ProjectRuntimeConfig;
      readonly projectRoot: string;
      readonly detectPath: string | undefined;
    }) => Effect.Effect<string>;
  }
>()("t3/projectRuntimes/RuntimeStartApprovals") {}

const MAX_DEFINITION_FILES = 64;
const MAX_DEFINITION_BYTES = 1024 * 1024;
const UNREADABLE = "unreadable";
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const home = yield* HostProcess.HomeDirectory;

  const sha256 = (bytes: Uint8Array) =>
    digest.digest(Digest.sha256, bytes).pipe(Effect.map(Hex.encode), Effect.orDie);

  const findApproval = SqlSchema.findOneOption({
    Request: Schema.Struct({ projectId: ProjectId, runtimeId: Schema.String }),
    Result: Schema.Struct({ fingerprint: Schema.NullOr(Schema.String) }),
    execute: ({ projectId, runtimeId }) => sql`
      SELECT fingerprint FROM runtime_start_approvals
      WHERE project_id = ${projectId} AND runtime_id = ${runtimeId}
    `,
  });

  const findStop = SqlSchema.findOneOption({
    Request: Schema.Struct({ projectId: ProjectId, runtimeId: Schema.String }),
    Result: Schema.Struct({ stoppedBy: RuntimeStoppedBy }),
    execute: ({ projectId, runtimeId }) => sql`
      SELECT stopped_by AS "stoppedBy" FROM runtime_stops
      WHERE project_id = ${projectId} AND runtime_id = ${runtimeId}
    `,
  });

  const definitionFiles = Effect.fn("RuntimeStartApprovals.definitionFiles")(function* (
    detectPath: string,
    projectRoot: string,
  ) {
    const info = yield* fs.stat(detectPath);
    const regularFilesIn = Effect.fn("RuntimeStartApprovals.regularFilesIn")(function* (
      directory: string,
    ) {
      const names = (yield* fs.readDirectory(directory)).toSorted();
      const files: Array<string> = [];
      for (const name of names) {
        const file = path.join(directory, name);
        const entry = yield* fs.stat(file).pipe(Effect.option);
        if (Option.isSome(entry) && entry.value.type === "File") files.push(file);
      }
      return files;
    });
    if (info.type === "Directory") return yield* regularFilesIn(detectPath);
    const directory = path.dirname(detectPath);
    const isLoose =
      path.resolve(directory) === path.resolve(projectRoot) ||
      path.resolve(directory) === path.resolve(home);
    return isLoose ? [detectPath] : yield* regularFilesIn(directory);
  });

  const definitionPart = Effect.fn("RuntimeStartApprovals.definitionPart")(function* (
    detectPath: string,
    projectRoot: string,
  ) {
    const files = yield* definitionFiles(detectPath, projectRoot);
    const sized = yield* Effect.forEach(files, (file) =>
      fs.stat(file).pipe(
        Effect.map((info) => ({ name: path.basename(file), file, size: Number(info.size) })),
        Effect.orElseSucceed(() => ({ name: path.basename(file), file, size: -1 })),
      ),
    );
    const total = sized.reduce((sum, entry) => sum + Math.max(entry.size, 0), 0);
    if (sized.length > MAX_DEFINITION_FILES || total > MAX_DEFINITION_BYTES) {
      return sized.map((entry) => [entry.name, entry.size]);
    }
    return yield* Effect.forEach(sized, (entry) =>
      fs.readFile(entry.file).pipe(
        Effect.flatMap(sha256),
        Effect.map((contentHash) => [entry.name, contentHash]),
        Effect.orElseSucceed(() => [entry.name, UNREADABLE]),
      ),
    );
  });

  const fingerprint: RuntimeStartApprovals["Service"]["fingerprint"] = Effect.fn(
    "RuntimeStartApprovals.fingerprint",
  )(function* ({ runtime, projectRoot, detectPath }) {
    const definition =
      detectPath === undefined
        ? null
        : yield* definitionPart(detectPath, projectRoot).pipe(
            Effect.orElseSucceed(() => UNREADABLE),
          );
    const commands = {
      status: runtime.status,
      start: runtime.start,
      stop: runtime.stop ?? null,
      exec: runtime.exec,
    };
    const json = yield* encodeJson({ commands, definition }).pipe(Effect.orDie);
    return yield* sha256(new TextEncoder().encode(json));
  });

  return RuntimeStartApprovals.of({
    approval: Effect.fn("RuntimeStartApprovals.approval")(function* (input) {
      const row = yield* findApproval(input).pipe(Effect.orDie);
      if (Option.isNone(row)) return "missing" as const;
      return row.value.fingerprint === (yield* fingerprint(input))
        ? ("approved" as const)
        : ("changed" as const);
    }),
    stoppedBy: Effect.fn("RuntimeStartApprovals.stoppedBy")(function* (input) {
      return Option.getOrUndefined(
        Option.map(yield* findStop(input).pipe(Effect.orDie), (row) => row.stoppedBy),
      );
    }),
    recordStop: Effect.fn("RuntimeStartApprovals.recordStop")(function* ({
      projectId,
      runtimeId,
      by,
    }) {
      const stoppedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO runtime_stops (project_id, runtime_id, stopped_by, stopped_at)
        VALUES (${projectId}, ${runtimeId}, ${by}, ${stoppedAt})
        ON CONFLICT (project_id, runtime_id)
        DO UPDATE SET stopped_by = excluded.stopped_by, stopped_at = excluded.stopped_at
      `.pipe(Effect.orDie);
    }),
    clearAgentStop: Effect.fn("RuntimeStartApprovals.clearAgentStop")(function* ({
      projectId,
      runtimeId,
    }) {
      yield* sql`
        DELETE FROM runtime_stops
        WHERE project_id = ${projectId} AND runtime_id = ${runtimeId} AND stopped_by = 'agent'
      `.pipe(Effect.orDie);
    }),
    fingerprint,
  });
});

export const layer = Layer.effect(RuntimeStartApprovals, make);

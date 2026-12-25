// oxlint-disable effecttsgo/node-builtin-import -- a launch is recorded synchronously, before the SDK's spawn callback returns
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectRuntimeConfig } from "@t3tools/contracts/projectRuntimes";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ServerConfig from "../config.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProcessRunner } from "../processRunner.ts";
import { ProjectRuntimeResolver } from "./ProjectRuntimeResolver.ts";
import { RuntimeService } from "./RuntimeService.ts";
import {
  reapInsideRuntime,
  stopInsideRuntime,
  type RuntimeProcessMarker,
  type RuntimeStopMode,
} from "./runtimeExec.ts";

const SHUTDOWN_STOP_WAIT = "10 seconds";
const SHUTDOWN_POLL = "50 millis";

const LaunchRecord = Schema.Struct({
  version: Schema.Literal(1),
  hostname: Schema.String,
  ownerPid: Schema.Int,
  ownerRun: Schema.String,
  projectId: ProjectId,
  runtimeId: Schema.String,
  projectRoot: Schema.String,
  execId: Schema.String,
  mode: Schema.Literals(["session", "terminal"]),
});
type LaunchRecord = typeof LaunchRecord.Type;
const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(LaunchRecord));

export interface RuntimeExecLaunch {
  readonly projectId: ProjectId;
  readonly runtimeId: string;
  readonly projectRoot: string;
  readonly execId: string;
  readonly mode: RuntimeStopMode;
}

export class RuntimeExecCleanup extends Context.Service<
  RuntimeExecCleanup,
  {
    /**
     * Records a launch before it spawns, so a later startup can clean up what it leaves inside the
     * runtime. The returned function removes the record and is safe to call twice.
     */
    readonly remember: (launch: RuntimeExecLaunch) => () => void;
    /**
     * Stops what a launch left inside the runtime. The stop outlives its caller and is waited for
     * at shutdown. Never fails.
     */
    readonly stopInside: (input: {
      readonly runtime: ProjectRuntimeConfig;
      readonly projectRoot: string;
      readonly marker: RuntimeProcessMarker;
      readonly mode?: RuntimeStopMode;
      readonly forget?: () => void;
    }) => Effect.Effect<void>;
  }
>()("t3/projectRuntimes/RuntimeExecCleanup") {}

const ownerMayBeAlive = (record: LaunchRecord, ownerRun: string) => {
  if (record.ownerPid === process.pid) return record.ownerRun === ownerRun;
  try {
    process.kill(record.ownerPid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const readLeftoverRecords = (
  input: { readonly directory: string; readonly ownerRun: string },
  hostname: string,
) => {
  const byProject = new Map<ProjectId, Array<{ path: string; record: LaunchRecord }>>();
  let files: ReadonlyArray<string> = [];
  try {
    files = NodeFS.readdirSync(input.directory).filter((file) => file.endsWith(".json"));
  } catch {}
  for (const file of files) {
    const path = NodePath.join(input.directory, file);
    let record: LaunchRecord;
    try {
      record = decodeRecord(NodeFS.readFileSync(path, "utf8"));
    } catch {
      continue;
    }
    if (record.hostname !== hostname || ownerMayBeAlive(record, input.ownerRun)) continue;
    byProject.set(record.projectId, [...(byProject.get(record.projectId) ?? []), { path, record }]);
  }
  return byProject;
};

/**
 * Cleans up after launches whose server is gone. A runtime that is stopped holds nothing; one
 * that can't be checked keeps its records for the next startup.
 */
export const reapLeftoverExecs = Effect.fn("RuntimeExecCleanup.reapLeftoverExecs")(
  function* (input: { readonly directory: string; readonly ownerRun: string }) {
    const runtimeService = yield* RuntimeService;
    const resolver = yield* ProjectRuntimeResolver;
    const projects = yield* ProjectStoreV2;
    const hostname = NodeOS.hostname();

    const byProject = readLeftoverRecords(input, hostname);
    const remove = (entries: ReadonlyArray<{ path: string }>) =>
      Effect.sync(() => {
        for (const { path } of entries) NodeFS.rmSync(path, { force: true });
      });

    yield* Effect.forEach(
      byProject,
      ([projectId, entries]) =>
        Effect.gen(function* () {
          const row = Option.getOrUndefined(yield* projects.get(projectId).pipe(Effect.orDie));
          const resolution =
            row === undefined
              ? undefined
              : yield* resolver.resolve({ projectId, workspaceRoot: row.workspaceRoot });
          if (row === undefined || resolution === undefined || resolution.kind !== "runtime") {
            return yield* remove(entries);
          }
          const same = entries.filter(
            ({ record }) =>
              record.runtimeId === resolution.runtimeId && record.projectRoot === row.workspaceRoot,
          );
          yield* remove(entries.filter((entry) => !same.includes(entry)));
          if (same.length === 0) return;
          const checked = yield* runtimeService.check(projectId).pipe(Effect.result);
          if (checked._tag === "Failure") return;
          if (checked.success.state === "stopped") return yield* remove(same);
          if (checked.success.state !== "running") return;
          for (const mode of ["session", "terminal"] as const) {
            const ofMode = same.filter(({ record }) => record.mode === mode);
            if (ofMode.length === 0) continue;
            const reaped = yield* reapInsideRuntime({
              runtime: resolution.runtime,
              projectRoot: row.workspaceRoot,
              execIds: ofMode.map(({ record }) => record.execId),
              mode,
            }).pipe(Effect.result);
            if (reaped._tag === "Success") yield* remove(ofMode);
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("Cleaning up a runtime's leftover processes failed", { cause }),
          ),
        ),
      { discard: true },
    );
  },
);

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const context = yield* Effect.context<
    ProcessRunner | RuntimeService | ProjectRuntimeResolver | ProjectStoreV2
  >();
  const runSync = Effect.runSyncWith(context);
  const directory = NodePath.join(stateDir, "runtime-execs");
  const hostname = NodeOS.hostname();
  const ownerRun = SecureRandom.uuidV4Unsafe();
  const live = new Set<string>();
  const stops = yield* FiberSet.make<void>();

  // Added after the FiberSet, so it runs first: stops already underway get time to finish before
  // the set interrupts them.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      while (live.size > 0) yield* Effect.sleep(SHUTDOWN_POLL);
    }).pipe(Effect.timeoutOption(SHUTDOWN_STOP_WAIT), Effect.asVoid),
  );

  yield* Effect.try({
    try: () => NodeFS.mkdirSync(directory, { recursive: true }),
    catch: () => undefined,
  }).pipe(Effect.ignore);
  yield* reapLeftoverExecs({ directory, ownerRun }).pipe(
    Effect.provideContext(context),
    Effect.forkScoped,
  );

  const remember: RuntimeExecCleanup["Service"]["remember"] = (launch) => {
    const recordPath = NodePath.join(directory, `${launch.execId}.json`);
    const forget = () => {
      live.delete(launch.execId);
      try {
        NodeFS.rmSync(recordPath, { force: true });
      } catch {}
    };
    live.add(launch.execId);
    try {
      const pendingPath = `${recordPath}.pending`;
      NodeFS.mkdirSync(directory, { recursive: true });
      NodeFS.writeFileSync(
        pendingPath,
        JSON.stringify({
          version: 1,
          hostname,
          ownerPid: process.pid,
          ownerRun,
          ...launch,
        } satisfies LaunchRecord),
      );
      NodeFS.renameSync(pendingPath, recordPath);
    } catch (cause) {
      runSync(Effect.logWarning("Could not record a runtime launch", { cause }));
    }
    return forget;
  };

  const stopInside: RuntimeExecCleanup["Service"]["stopInside"] = Effect.fn(
    "RuntimeExecCleanup.stopInside",
  )(function* (input) {
    const { forget, ...stop } = input;
    const fiber = yield* FiberSet.run(
      stops,
      stopInsideRuntime(stop).pipe(
        Effect.provideContext(context),
        Effect.catchCause((cause) =>
          Effect.logDebug("Stopping inside a runtime failed", { cause }),
        ),
        Effect.onExit((exit) =>
          Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
            ? Effect.void
            : Effect.sync(() => forget?.()),
        ),
      ),
    );
    yield* Fiber.await(fiber);
  });

  return RuntimeExecCleanup.of({ remember, stopInside });
});

export const layer = Layer.effect(RuntimeExecCleanup, make);

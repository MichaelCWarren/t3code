import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { RUN_IN_HOST, type ThreadRunIn } from "@t3tools/contracts/projectRuntimes";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { hasProjectRuntimes } from "@t3tools/shared/projectRuntimes";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { RuntimeService } from "./RuntimeService.ts";
import { RuntimeStartApprovals } from "./RuntimeStartApprovals.ts";

type LaunchInput = Pick<OrchestrationV2ThreadLaunchInput, "projectId" | "threadId" | "runIn">;

/**
 * Records a person's approval of a project's runtime definition, and clears a person's Stop.
 * Only a person may give that, so nothing an agent can call imports this. A person starting the
 * runtime, sending a message or launching a thread each count.
 */
export class RuntimeStartApprovalWrites extends Context.Service<
  RuntimeStartApprovalWrites,
  {
    /** Approves the runtime the project resolves to now, clears a Stop, then starts it. */
    readonly start: RuntimeService["Service"]["start"];
    /**
     * A person creating a thread or sending a message approves the project's runtime before the
     * command is dispatched. If dispatch fails, what this call changed is undone. Guest,
     * scheduled and agent-sent messages approve nothing.
     */
    readonly withClientCommandApproval: <A, E, R>(
      command: OrchestrationV2Command,
      dispatch: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Launching a thread from a client approves the project's runtime the same way. */
    readonly withLaunchApproval: <A, E, R>(
      input: LaunchInput,
      launch: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("t3/projectRuntimes/RuntimeStartApprovalWrites") {}

interface StoredApproval {
  readonly fingerprint: string | null;
  readonly approvedAt: string;
}

interface StoredStop {
  readonly stoppedBy: string;
  readonly stoppedAt: string;
}

interface Change {
  readonly projectId: ProjectId;
  readonly runtimeId: string;
  readonly written: { readonly fingerprint: string; readonly approvedAt: string } | null;
  readonly previousApproval: StoredApproval | null;
  readonly deletedStop: StoredStop | null;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const runtimes = yield* RuntimeService;
  const approvals = yield* RuntimeStartApprovals;
  const settings = yield* ServerSettingsService;
  const projection = yield* ProjectionStoreV2;

  const readApproval = Effect.fn("RuntimeStartApprovalWrites.readApproval")(function* (
    projectId: ProjectId,
    runtimeId: string,
  ) {
    const rows = yield* sql<StoredApproval>`
      SELECT fingerprint, approved_at AS "approvedAt" FROM runtime_start_approvals
      WHERE project_id = ${projectId} AND runtime_id = ${runtimeId}
    `;
    return rows[0] ?? null;
  });

  const readStop = Effect.fn("RuntimeStartApprovalWrites.readStop")(function* (
    projectId: ProjectId,
    runtimeId: string,
  ) {
    const rows = yield* sql<StoredStop>`
      SELECT stopped_by AS "stoppedBy", stopped_at AS "stoppedAt" FROM runtime_stops
      WHERE project_id = ${projectId} AND runtime_id = ${runtimeId}
    `;
    return rows[0] ?? null;
  });

  const writeApproval = (
    projectId: ProjectId,
    runtimeId: string,
    fingerprint: string,
    approvedAt: string,
  ) => sql`
    INSERT INTO runtime_start_approvals (project_id, runtime_id, approved_at, fingerprint)
    VALUES (${projectId}, ${runtimeId}, ${approvedAt}, ${fingerprint})
    ON CONFLICT (project_id, runtime_id)
    DO UPDATE SET approved_at = excluded.approved_at, fingerprint = excluded.fingerprint
  `;

  const deleteStop = (projectId: ProjectId, runtimeId: string) =>
    sql`DELETE FROM runtime_stops WHERE project_id = ${projectId} AND runtime_id = ${runtimeId}`;

  /** The approval is of what the runtime resolves to at this moment. */
  const approveCurrentRuntime = Effect.fn("RuntimeStartApprovalWrites.approveCurrentRuntime")(
    function* (projectId: ProjectId) {
      const current = yield* runtimes.getProjectRuntime(projectId);
      if (current?.resolution.kind !== "runtime") return null;
      const { runtimeId, runtime, detectPath } = current.resolution;
      const fingerprint = yield* approvals.fingerprint({
        runtime,
        projectRoot: current.projectRoot,
        detectPath,
      });
      const previousApproval = yield* readApproval(projectId, runtimeId).pipe(Effect.orDie);
      const stop = yield* readStop(projectId, runtimeId).pipe(Effect.orDie);
      const approvalCurrent = previousApproval?.fingerprint === fingerprint;
      if (approvalCurrent && stop === null) return null;
      const approvedAt = DateTime.formatIso(yield* DateTime.now);
      if (!approvalCurrent) {
        yield* writeApproval(projectId, runtimeId, fingerprint, approvedAt).pipe(Effect.orDie);
      }
      if (stop !== null) yield* deleteStop(projectId, runtimeId).pipe(Effect.orDie);
      return {
        projectId,
        runtimeId,
        written: approvalCurrent ? null : { fingerprint, approvedAt },
        previousApproval: approvalCurrent ? null : previousApproval,
        deletedStop: stop,
      } satisfies Change;
    },
  );

  /** Restores only what this call changed, and only where the row still holds what it wrote. */
  const undo = Effect.fn("RuntimeStartApprovalWrites.undo")(function* (change: Change) {
    const { projectId, runtimeId, written, previousApproval, deletedStop } = change;
    if (written !== null) {
      yield* previousApproval === null
        ? sql`
            DELETE FROM runtime_start_approvals
            WHERE project_id = ${projectId} AND runtime_id = ${runtimeId}
              AND fingerprint = ${written.fingerprint} AND approved_at = ${written.approvedAt}
          `
        : sql`
            UPDATE runtime_start_approvals
            SET fingerprint = ${previousApproval.fingerprint}, approved_at = ${previousApproval.approvedAt}
            WHERE project_id = ${projectId} AND runtime_id = ${runtimeId}
              AND fingerprint = ${written.fingerprint} AND approved_at = ${written.approvedAt}
          `;
    }
    if (deletedStop !== null) {
      yield* sql`
        INSERT INTO runtime_stops (project_id, runtime_id, stopped_by, stopped_at)
        VALUES (${projectId}, ${runtimeId}, ${deletedStop.stoppedBy}, ${deletedStop.stoppedAt})
        ON CONFLICT (project_id, runtime_id) DO NOTHING
      `;
    }
  });

  const logAndIgnore = <A>(fallback: A) =>
    Effect.catchCause((cause: Cause.Cause<unknown>) =>
      Effect.logWarning("Runtime approval could not be recorded", cause).pipe(Effect.as(fallback)),
    );

  const withApproval = Effect.fn("RuntimeStartApprovalWrites.withApproval")(function* <A, E, R>(
    projectIdOf: Effect.Effect<ProjectId | null>,
    effect: Effect.Effect<A, E, R>,
  ) {
    const change = yield* Effect.gen(function* () {
      if (!hasProjectRuntimes((yield* settings.getSettings).runtimes)) return null;
      const projectId = yield* projectIdOf;
      return projectId === null ? null : yield* approveCurrentRuntime(projectId);
    }).pipe(logAndIgnore(null));
    if (change === null) return yield* effect;
    return yield* effect.pipe(
      // An interrupted command may already be accepted, so only a failure undoes the approval.
      Effect.onError((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.void : undo(change).pipe(logAndIgnore(undefined)),
      ),
    );
  });

  const projectUnlessHostThread = (shell: {
    readonly projectId: ProjectId;
    readonly runIn?: ThreadRunIn | undefined;
  }) => (shell.runIn === RUN_IN_HOST ? null : shell.projectId);

  const projectOfPersonCommand = (command: OrchestrationV2Command) => {
    if (command.type === "thread.create") return Effect.succeed(projectUnlessHostThread(command));
    if (
      command.type !== "message.dispatch" ||
      command.guestMessageId !== undefined ||
      command.scheduledTaskId !== undefined ||
      command.senderThreadId !== undefined ||
      command.linkedSender !== undefined ||
      command.delegatedCompletion !== undefined
    ) {
      return Effect.succeed(null);
    }
    return projection
      .getThreadShell(command.threadId)
      .pipe(Effect.map((shell) => (shell === null ? null : projectUnlessHostThread(shell))));
  };

  const projectOfLaunch = (input: LaunchInput) => {
    if (input.threadId === undefined) return Effect.succeed(projectUnlessHostThread(input));
    // A client-chosen threadId with no shell yet is a new thread.
    return projection
      .getThreadShell(input.threadId)
      .pipe(Effect.map((shell) => projectUnlessHostThread(shell ?? input)));
  };

  // A runtime removed and added again under the same id asks again.
  const withdrawRemoved = Effect.fn("RuntimeStartApprovalWrites.withdrawRemoved")(function* (
    current: ServerSettings,
  ) {
    const removeAll = hasProjectRuntimes(current.runtimes) === false;
    const kept = Object.keys(current.runtimes ?? {});
    yield* (
      removeAll
        ? sql`DELETE FROM runtime_start_approvals`
        : sql`DELETE FROM runtime_start_approvals WHERE runtime_id NOT IN ${sql.in(kept)}`
    ).pipe(Effect.ignoreCause({ log: true }));
    yield* (
      removeAll
        ? sql`DELETE FROM runtime_stops`
        : sql`DELETE FROM runtime_stops WHERE runtime_id NOT IN ${sql.in(kept)}`
    ).pipe(Effect.ignoreCause({ log: true }));
  });

  yield* Effect.gen(function* () {
    const changes = yield* settings.subscribeChanges;
    yield* settings.ready;
    yield* withdrawRemoved(yield* settings.getSettings);
    yield* Stream.runForEach(changes, withdrawRemoved);
  }).pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);

  return RuntimeStartApprovalWrites.of({
    start: Effect.fn("RuntimeStartApprovalWrites.start")(function* (projectId) {
      yield* approveCurrentRuntime(projectId);
      return yield* runtimes.start(projectId);
    }),
    withClientCommandApproval: Effect.fn("RuntimeStartApprovalWrites.withClientCommandApproval")(
      function* <A, E, R>(command: OrchestrationV2Command, dispatch: Effect.Effect<A, E, R>) {
        return yield* withApproval(
          projectOfPersonCommand(command).pipe(logAndIgnore(null)),
          dispatch,
        );
      },
    ),
    withLaunchApproval: Effect.fn("RuntimeStartApprovalWrites.withLaunchApproval")(function* <
      A,
      E,
      R,
    >(input: LaunchInput, launch: Effect.Effect<A, E, R>) {
      return yield* withApproval(projectOfLaunch(input).pipe(logAndIgnore(null)), launch);
    }),
  });
});

export const layer = Layer.effect(RuntimeStartApprovalWrites, make);

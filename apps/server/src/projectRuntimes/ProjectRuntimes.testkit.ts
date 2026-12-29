import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PROJECT_RUNTIME_PRESETS } from "@t3tools/contracts/projectRuntimePresets";
import {
  type ProjectRuntimeConfig,
  ProjectRuntimeId,
  type ThreadRunIn,
} from "@t3tools/contracts/projectRuntimes";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2LinkOrigin } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as NetService from "@t3tools/shared/Net";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProcessRunner, type ProcessRunInput } from "../processRunner.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as ProjectRuntimeResolver from "./ProjectRuntimeResolver.ts";
import * as RuntimeExecCleanup from "./RuntimeExecCleanup.ts";
import * as RuntimePortRelay from "./RuntimePortRelay.ts";
import * as RuntimeService from "./RuntimeService.ts";
import * as RuntimeStartApprovals from "./RuntimeStartApprovals.ts";

export { createProject } from "../orchestration-v2/ProjectionStore.testkit.ts";

export const providerInstanceId = ProviderInstanceId.make("codex");
export const RUNTIME_ID = ProjectRuntimeId.make("dev");

/** The dev preset with `extra` over it; its detect path is the folder `.devcontainer`. */
export const devRuntime = (extra: Partial<ProjectRuntimeConfig> = {}): ProjectRuntimeConfig => ({
  ...PROJECT_RUNTIME_PRESETS.find((preset) => preset.id === RUNTIME_ID)!.runtime,
  detect: { paths: [".devcontainer"] },
  ...extra,
});

// Runs open no provider session: the effect worker that would ask for one never runs.
const adapter = {
  instanceId: providerInstanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process in project runtime tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;

/**
 * The real orchestrator, thread management, project store, runtime resolver and start approvals
 * over one in-memory database. Settings come from `settings`; the host home is `home`.
 */
export const layer = (input: {
  readonly settings: DeepPartial<ServerSettings>;
  readonly home: string;
}) =>
  Layer.mergeAll(
    ProjectRuntimeResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer)),
    RuntimeStartApprovals.layer,
    ProjectStore.layer,
    ProviderReplayHarness.layerWithRegistry(
      { name: "project-runtimes" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerDatabase,
        ServerSettingsService.layerTest(input.settings),
        Layer.succeed(HostProcess.HomeDirectory, input.home),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );

/**
 * `layer` plus the real runtime service and exec cleanup, running runtime commands through
 * `runner`. Server state lives under a scoped temporary folder.
 */
export const layerWithRuntimeService = (input: {
  readonly settings: DeepPartial<ServerSettings>;
  readonly home: string;
  readonly runner: Layer.Layer<ProcessRunner>;
}) =>
  RuntimeExecCleanup.layer.pipe(
    Layer.provideMerge(RuntimeService.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        RuntimePortRelay.layer.pipe(Layer.provide(NetService.layer)),
        ServerEnvironment.layer.pipe(Layer.provide(ServerSecretStore.layer)),
      ),
    ),
    Layer.provideMerge(ServerConfig.layerTest(input.home, { prefix: "t3-project-runtimes-" })),
    Layer.provideMerge(input.runner),
    Layer.provideMerge(layer(input)),
  );

const output = (stdout: string, code = 0) => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

export type RuntimeCliCall = "status" | "start" | "stop" | "path-check" | "process-list";

/**
 * Stands in for a runtime's command line client: `runtime`'s status, start, stop and exec
 * commands each name their own program. The runtime sees every folder it is asked to check.
 */
export const makeRuntimeCli = (
  runtime: ProjectRuntimeConfig,
  options: {
    readonly running?: boolean;
    readonly statusExitCode?: number;
    readonly processTable?: () => string;
  } = {},
) => {
  const calls: Array<RuntimeCliCall> = [];
  const state = { running: options.running ?? true };
  const answer = (input: ProcessRunInput) => {
    if (input.command === runtime.status.args[0]) {
      calls.push("status");
      return output(state.running ? "running" : "stopped", options.statusExitCode);
    }
    if (input.command === runtime.start.args[0]) {
      calls.push("start");
      state.running = true;
      return output("");
    }
    if (input.command === runtime.stop?.args[0]) {
      calls.push("stop");
      state.running = false;
      return output("");
    }
    const checks = input.args.indexOf("t3-path-check");
    if (input.command === runtime.exec.args[0] && checks >= 0) {
      calls.push("path-check");
      const folders = (input.args.length - checks - 1) / 3;
      return output(["/workspace", ...Array.from({ length: folders }, () => "ok")].join("\n"));
    }
    if (input.command === runtime.exec.args[0]) {
      calls.push("process-list");
      return output(options.processTable?.() ?? "");
    }
    return output("", 127);
  };
  const run = (input: ProcessRunInput) => Effect.sync(() => answer(input));
  return { calls, state, run, layer: Layer.succeed(ProcessRunner, ProcessRunner.of({ run })) };
};

/** A project folder with a host home beside it, under a scoped temporary folder. */
export const makeFolders = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-project-runtimes-" }),
  );
  const folders = {
    parent,
    workspaceRoot: path.join(parent, "app"),
    worktreePath: path.join(parent, "app-worktree"),
    home: path.join(parent, "home"),
  };
  yield* fs.makeDirectory(folders.workspaceRoot, { recursive: true });
  yield* fs.makeDirectory(folders.home, { recursive: true });
  return folders;
});

const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

export const createThread = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath?: string | null;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly runIn?: ThreadRunIn;
  readonly linkOrigin?: OrchestrationV2LinkOrigin;
}) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${input.threadId}`),
      threadId: input.threadId,
      projectId: input.projectId,
      title: "Runtime thread",
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: input.runtimeMode ?? "full-access",
      interactionMode: input.interactionMode ?? "default",
      branch: null,
      worktreePath: input.worktreePath ?? null,
      ...(input.runIn === undefined ? {} : { runIn: input.runIn }),
      ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
      createdBy: "user",
      creationSource: "web",
    }),
  );

/** Sends a message that starts a run; it stays `starting` while no provider answers. */
export const startRun = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}`),
      text: "Build it",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
    return runs.at(-1)!;
  });

/** Ends the run as a provider reporting its turn done would. */
export const completeRun = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.at(-1)!;
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`completed:${run.id}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        },
      ],
    });
  });

/** Records a person's approval of `runtime` for the project, or a stale one when `stale`. */
export const approveRuntime = (input: {
  readonly projectId: ProjectId;
  readonly runtime: ProjectRuntimeConfig;
  readonly projectRoot: string;
  readonly detectPath: string | undefined;
  readonly stale?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const approvals = yield* RuntimeStartApprovals.RuntimeStartApprovals;
    const fingerprint =
      input.stale === true
        ? "stale"
        : yield* approvals.fingerprint({
            runtime: input.runtime,
            projectRoot: input.projectRoot,
            detectPath: input.detectPath,
          });
    yield* sql`
      INSERT INTO runtime_start_approvals (project_id, runtime_id, approved_at, fingerprint)
      VALUES (${input.projectId}, ${RUNTIME_ID}, ${DateTime.formatIso(at)}, ${fingerprint})
    `;
  });

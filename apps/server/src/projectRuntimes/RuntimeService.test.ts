import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { PROJECT_RUNTIME_PRESETS } from "@t3tools/contracts/projectRuntimePresets";
import type { ProjectRuntimeConfig, ProjectRuntimeId } from "@t3tools/contracts/projectRuntimes";
import {
  RUNTIME_DROP_COPY_MAX_BYTES,
  RuntimeCommandError,
  RuntimeMissingError,
  RuntimeStartNotApprovedError,
  RuntimeUnavailableError,
  type RuntimeError,
  type RuntimeProjectState,
} from "@t3tools/contracts/projectRuntimeState";
import type { ServerSettings, ServerSettingsError } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { removeDroppedCopies } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectionStoreTestkit from "../orchestration-v2/ProjectionStore.testkit.ts";
import { layer as processRunnerLayer } from "../processRunner.ts";
import * as T3ProjectFileLoaderModule from "../project/T3ProjectFileLoader.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  ProjectRuntimeResolver,
  layer as resolverLayer,
  type ProjectRuntimeResolution,
} from "./ProjectRuntimeResolver.ts";
import {
  RuntimePortForwardError,
  RuntimePortRelay,
  layer as runtimePortRelayLayer,
} from "./RuntimePortRelay.ts";
import { RuntimeService, layer as runtimeServiceLayer } from "./RuntimeService.ts";
import * as RuntimeStartApprovals from "./RuntimeStartApprovals.ts";
import * as RuntimeStartApprovalWrites from "./RuntimeStartApprovalWrites.ts";

const projectId = ProjectId.make("project-a");
const runtimeId = "test-runtime" as ProjectRuntimeId;

const sh = (script: string) => ["sh", "-c", script, "t3-test"] as [string, ...string[]];

const defaultStatus = (dir: string) =>
  `echo x >> ${dir}/statuses; if [ -f ${dir}/up ]; then echo running; else echo stopped; fi`;
const defaultStart = (dir: string) => `echo x >> ${dir}/starts; touch ${dir}/up`;
const defaultStop = (dir: string) => `echo x >> ${dir}/stops; rm -f ${dir}/up`;
const countingExecArgs = (dir: string, runtimeHome?: string) =>
  sh(
    `echo x >> ${dir}/checks; ${runtimeHome === undefined ? "" : `HOME=${runtimeHome} `}exec "$@"`,
  ) as ReadonlyArray<string> as [string, ...string[]];

const idlePortRelay = runtimePortRelayLayer.pipe(
  Layer.provide(Layer.mergeAll(NetService.layer, processRunnerLayer)),
);

const environmentId = EnvironmentId.make("environment-runtime-service");
const buildBoxEnvironment = Layer.succeed(
  ServerEnvironment,
  ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(environmentId),
    getDescriptor: Effect.succeed({
      environmentId,
      label: "Build box",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true },
    }),
  }),
);

const messageThreadId = ThreadId.make("thread-a");
const hostThreadId = ThreadId.make("thread-host");

/** Real project and projection stores holding the project and the thread messages are sent in. */
const layerStores = <E, R>(
  database: Layer.Layer<SqlClient.SqlClient, E, R>,
  workspaceRoot: string,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* ProjectionStoreTestkit.createProject({ projectId, workspaceRoot });
      yield* ProjectionStoreTestkit.createThread({ threadId: messageThreadId, projectId });
      yield* ProjectionStoreTestkit.createThread({
        threadId: hostThreadId,
        projectId,
        runIn: "host",
      });
    }).pipe(Effect.orDie),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ProjectStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ),
    ),
    Layer.provideMerge(database),
    Layer.orDie,
  );

const { CLAUDE_CONFIG_DIR: _claudeConfigDir, ...hostEnvironment } = process.env;

const scenario = <A, E>(
  options: {
    readonly running?: boolean;
    readonly commands?: (dir: string) => {
      status?: string;
      start?: string;
      stop?: string;
      ports?: string;
    };
    readonly exec?: Partial<ProjectRuntimeConfig["exec"]>;
    readonly pathMap?: (dir: string) => NonNullable<ProjectRuntimeConfig["pathMap"]>;
    readonly resolution?: (runtime: ProjectRuntimeConfig) => ProjectRuntimeResolution;
    /** The runtime user's home, under the scenario folder. */
    readonly runtimeHome?: string;
    /** Reuses this folder, so a second scenario carries the same commands as the first. */
    readonly dir?: string;
    /** Set to start from no approvals, kept in memory or in this database file. */
    readonly approvals?: { readonly dbPath?: string };
    readonly settings?: (
      runtime: ProjectRuntimeConfig,
    ) => Layer.Layer<ServerSettingsService, ServerSettingsError>;
    readonly portRelay?: Layer.Layer<RuntimePortRelay>;
  },
  body: (context: {
    readonly dir: string;
    readonly service: RuntimeService["Service"];
    readonly count: (file: string) => Effect.Effect<number>;
    readonly replaceRuntime: Effect.Effect<void>;
    readonly setResolution: (resolution: ProjectRuntimeResolution) => void;
    readonly calls: { readonly resolves: number; readonly threadShells: number };
  }) => Effect.Effect<
    A,
    E,
    | RuntimeService
    | RuntimeStartApprovals.RuntimeStartApprovals
    | RuntimeStartApprovalWrites.RuntimeStartApprovalWrites
    | Scope.Scope
    | ServerSettingsService
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.realPath(
      options.dir ?? (yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-service-" })),
    );
    const projectRoot = path.join(dir, "app");
    yield* fs.makeDirectory(projectRoot, { recursive: true });
    if (options.running) yield* fs.writeFileString(path.join(dir, "up"), "");
    const commands = options.commands?.(dir) ?? {};
    const runtime: ProjectRuntimeConfig = {
      displayName: "Test runtime",
      status: { args: sh(commands.status ?? defaultStatus(dir)), runningPattern: "running" },
      start: { args: sh(commands.start ?? defaultStart(dir)) },
      stop: { args: sh(commands.stop ?? defaultStop(dir)) },
      ...(commands.ports === undefined ? {} : { ports: { args: sh(commands.ports) } }),
      ...(options.pathMap === undefined ? {} : { pathMap: options.pathMap(dir) }),
      exec: {
        args: countingExecArgs(
          dir,
          options.runtimeHome === undefined ? undefined : path.join(dir, options.runtimeHome),
        ),
        cwd: "args",
        ...options.exec,
      },
    };
    const current = {
      resolution: options.resolution?.(runtime) ?? {
        kind: "runtime" as const,
        source: "chosen" as const,
        runtimeId,
        runtime,
      },
    };
    const calls = { resolves: 0, threadShells: 0 };
    const setResolution = (resolution: ProjectRuntimeResolution) => {
      current.resolution = resolution;
    };
    const replaceRuntime = Effect.sync(() => {
      if (current.resolution.kind === "runtime") {
        current.resolution = { ...current.resolution, runtime: { ...current.resolution.runtime } };
      }
    });
    const count = (file: string) =>
      fs.readFileString(path.join(dir, file)).pipe(
        Effect.map((text) => text.split("\n").filter((line) => line !== "").length),
        Effect.orElseSucceed(() => 0),
      );
    const approvalReads =
      options.approvals === undefined
        ? Layer.succeed(
            RuntimeStartApprovals.RuntimeStartApprovals,
            RuntimeStartApprovals.RuntimeStartApprovals.of({
              approval: () => Effect.succeed("approved"),
              stoppedBy: () => Effect.undefined,
              recordStop: () => Effect.void,
              clearAgentStop: () => Effect.void,
              fingerprint: () => Effect.succeed("fingerprint"),
            }),
          )
        : RuntimeStartApprovals.layer;
    const countedThreadShells = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.map(ProjectionStore.ProjectionStoreV2, (store) =>
        ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getThreadShell: (threadId) =>
            Effect.sync(() => {
              calls.threadShells += 1;
            }).pipe(Effect.andThen(store.getThreadShell(threadId))),
        }),
      ),
    );
    const database =
      options.approvals?.dbPath === undefined
        ? SqlitePersistence.layerMemory
        : SqlitePersistence.layerFromPath(options.approvals.dbPath);
    const layer = RuntimeStartApprovalWrites.layer.pipe(
      Layer.provide(countedThreadShells),
      Layer.provideMerge(runtimeServiceLayer),
      Layer.provideMerge(
        Layer.mergeAll(
          approvalReads,
          Layer.succeed(
            ProjectRuntimeResolver,
            ProjectRuntimeResolver.of({
              resolve: () =>
                Effect.sync(() => {
                  calls.resolves += 1;
                  return current.resolution;
                }),
              resolveAll: (inputs) =>
                Effect.sync(() => {
                  calls.resolves += inputs.length;
                  return inputs.map(() => current.resolution);
                }),
              detect: () => Effect.succeed(null),
            }),
          ),
          options.settings?.(runtime) ??
            ServerSettingsService.layerTest({ runtimes: { [runtimeId]: runtime } }),
          ServerConfig.layerTest(dir, { prefix: "t3-runtime-service-config-" }),
          processRunnerLayer,
          options.portRelay ?? idlePortRelay,
          buildBoxEnvironment,
          Layer.succeed(HostProcess.HomeDirectory, path.join(dir, "host-home")),
          Layer.succeed(HostProcess.Environment, hostEnvironment),
        ),
      ),
      Layer.provideMerge(layerStores(database, projectRoot)),
    );
    return yield* Effect.gen(function* () {
      const service = yield* RuntimeService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(serverConfig.attachmentsDir, { recursive: true });
      return yield* body({ dir, service, count, replaceRuntime, setResolution, calls });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.live("ensureReady reports starting before start runs, then checks paths", () =>
  scenario({}, ({ service, count }) =>
    Effect.gen(function* () {
      const events: Array<{ readonly tag: string; readonly startsSoFar: number }> = [];
      const ready = yield* service.ensureReady({
        projectId,
        onProgress: (event) =>
          count("starts").pipe(
            Effect.tap((startsSoFar) =>
              Effect.sync(() => events.push({ tag: event._tag, startsSoFar })),
            ),
            Effect.asVoid,
          ),
      });
      assert.deepEqual(events, [
        { tag: "starting", startsSoFar: 0 },
        { tag: "checkingPaths", startsSoFar: 1 },
      ]);
      assert.deepEqual(ready?.pathCheck.problems, []);
      assert.equal(ready?.runtimeId, runtimeId);
    }),
  ),
);

it.live("two concurrent ensureReady calls start the runtime once", () =>
  scenario({}, ({ service, count }) =>
    Effect.gen(function* () {
      yield* Effect.all([service.ensureReady({ projectId }), service.ensureReady({ projectId })], {
        concurrency: "unbounded",
      });
      assert.equal(yield* count("starts"), 1);
    }),
  ),
);

it.live("a start that leaves the runtime stopped sets error and fails", () =>
  scenario({ commands: (dir) => ({ start: `echo x >> ${dir}/starts` }) }, ({ service, count }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(service.ensureReady({ projectId }));
      assert.instanceOf(error, RuntimeCommandError);
      if (error._tag === "RuntimeCommandError") assert.equal(error.step, "start");
      assert.equal(yield* count("starts"), 1);
      const held = yield* service.getProjectRuntime(projectId);
      assert.equal(held?.state?.state, "error");
    }),
  ),
);

it.live("a start that exits 125 surfaces its stderr and is not retried", () =>
  scenario(
    {
      commands: (dir) => ({
        start: `echo x >> ${dir}/starts; echo 'approval needed in 1Password' >&2; exit 125`,
      }),
    },
    ({ service, count }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(service.ensureReady({ projectId }));
        assert.instanceOf(error, RuntimeCommandError);
        if (error._tag === "RuntimeCommandError") {
          assert.equal(error.step, "start");
          assert.equal(error.exitCode, 125);
          assert.include(error.message, "approval needed in 1Password");
        }
        assert.equal(yield* count("starts"), 1);
        const held = yield* service.getProjectRuntime(projectId);
        assert.equal(held?.state?.state, "error");
        assert.include(held?.state?.message ?? "", "approval needed in 1Password");

        yield* Effect.flip(service.ensureReady({ projectId }));
        assert.equal(yield* count("starts"), 2);
        assert.equal(yield* count("statuses"), 2);
      }),
  ),
);

it.live("a failed start falls back to stdout when stderr is empty", () =>
  scenario({ commands: () => ({ start: "echo 'log in first'; exit 1" }) }, ({ service }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(service.ensureReady({ projectId }));
      assert.instanceOf(error, RuntimeCommandError);
      assert.include(error.message, "log in first");
    }),
  ),
);

it.live("a failing status sets error and does not try to start", () =>
  scenario(
    { commands: (dir) => ({ status: `echo 'no daemon' >&2; exit 3`, start: defaultStart(dir) }) },
    ({ service, count }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(service.ensureReady({ projectId }));
        assert.instanceOf(error, RuntimeCommandError);
        if (error._tag === "RuntimeCommandError") assert.equal(error.step, "status");
        assert.equal(yield* count("starts"), 0);
      }),
  ),
);

it.live("a missing runtime fails without running a command", () =>
  scenario(
    {
      resolution: () => ({
        kind: "missing",
        runtimeId: "gone",
        from: "settings",
        reason: "not-configured",
      }),
    },
    ({ service, count }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(service.ensureReady({ projectId }));
        assert.instanceOf(error, RuntimeMissingError);
        assert.equal(yield* count("statuses"), 0);
        assert.equal(yield* count("starts"), 0);
      }),
  ),
);

it.live("with no runtimes configured, refresh resolves nothing", () =>
  scenario(
    {
      resolution: () => ({ kind: "host", source: "auto" }),
      settings: () => ServerSettingsService.layerTest({ runtimes: {} }),
    },
    ({ service, calls }) =>
      Effect.gen(function* () {
        yield* service.refresh;
        yield* service.refresh;
        assert.equal(calls.resolves, 0);
      }),
  ),
);

it.live("an unknown runtime shows as missing once work is attempted and clears when fixed", () =>
  scenario(
    {
      resolution: () => ({
        kind: "missing",
        runtimeId: "gone",
        from: "settings",
        reason: "not-configured",
      }),
      settings: () => ServerSettingsService.layerTest({ runtimes: {} }),
    },
    ({ service, setResolution }) =>
      Effect.gen(function* () {
        const emissions = yield* Queue.unbounded<ReadonlyArray<RuntimeProjectState>>();
        yield* service.streamStates.pipe(
          Stream.runForEach((states) => Queue.offer(emissions, states)),
          Effect.forkScoped,
        );
        const takeUntil = (accept: (states: ReadonlyArray<RuntimeProjectState>) => boolean) =>
          Effect.gen(function* () {
            while (true) {
              const states = yield* Queue.take(emissions);
              if (accept(states)) return states;
            }
          });

        assert.deepEqual(yield* takeUntil(() => true), []);
        assert.instanceOf(
          yield* Effect.flip(service.ensureReady({ projectId })),
          RuntimeMissingError,
        );
        const shown = yield* takeUntil((states) => states.length > 0);
        assert.deepEqual(
          shown.map(({ projectId: id, runtimeId: runtime, state }) => ({
            projectId: id,
            runtimeId: runtime,
            state,
          })),
          [{ projectId, runtimeId: "gone", state: "error" }],
        );

        setResolution({ kind: "host", source: "auto" });
        yield* service.refresh;
        assert.deepEqual(yield* takeUntil((states) => states.length === 0), []);
      }),
  ),
);

it.live("while no runtimes are configured, a person's message approves and reads nothing", () =>
  scenario(
    { approvals: {}, settings: () => ServerSettingsService.layerTest({ runtimes: {} }) },
    ({ calls }) =>
      Effect.gen(function* () {
        const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
        yield* writes.withClientCommandApproval(
          {
            type: "message.dispatch",
            threadId: messageThreadId,
            text: "hello",
            attachments: [],
          } as unknown as OrchestrationV2Command,
          Effect.void,
        );
        assert.equal(calls.threadShells, 0);
        assert.equal(calls.resolves, 0);
      }),
  ),
);

it.live("a host project returns null and runs no command", () =>
  scenario({ resolution: () => ({ kind: "host", source: "auto" }) }, ({ service, count }) =>
    Effect.gen(function* () {
      assert.isNull(yield* service.ensureReady({ projectId }));
      assert.equal(yield* count("statuses"), 0);
    }),
  ),
);

it.live("reportExecExit fails only for the runtime failure code", () =>
  scenario(
    {
      exec: { failureExitCode: 125 },
      commands: () => ({ status: "exit 3" }),
    },
    ({ service }) =>
      Effect.gen(function* () {
        yield* service.reportExecExit({ projectId, code: 1, stderr: "", markerSeen: false });
        yield* service.reportExecExit({ projectId, code: null, stderr: "", markerSeen: false });
        yield* service.reportExecExit({
          projectId,
          code: 125,
          stderr: "git's own exit",
          markerSeen: true,
        });
        assert.notEqual((yield* service.getProjectRuntime(projectId))?.state?.state, "error");

        const error = yield* Effect.flip(
          service.reportExecExit({
            projectId,
            code: 125,
            stderr: "container is gone",
            markerSeen: false,
          }),
        );
        assert.instanceOf(error, RuntimeUnavailableError);
        assert.include(error.message, "container is gone");
        const held = yield* service.getProjectRuntime(projectId);
        assert.equal(held?.state?.state, "error");
      }),
  ),
);

const slowStart = (dir: string, tail: string) => ({
  start: `echo x >> ${dir}/starts; while [ ! -f ${dir}/go ]; do sleep 0.05; done; ${tail}`,
});

const untilCount = (count: (file: string) => Effect.Effect<number>, file: string) =>
  count(file).pipe(
    Effect.repeat({
      until: (lines) => lines > 0,
      schedule: Schedule.spaced("20 millis"),
    }),
  );

const startingSignal = Effect.gen(function* () {
  const started = yield* Deferred.make<void>();
  return {
    started,
    onProgress: (event: { readonly _tag: string }) =>
      event._tag === "starting"
        ? Deferred.succeed(started, undefined).pipe(Effect.asVoid)
        : Effect.void,
  };
});

it.live("a caller interrupted while the runtime starts leaves the start running", () =>
  scenario({ commands: (dir) => slowStart(dir, `touch ${dir}/up`) }, ({ service, dir, count }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { started, onProgress } = yield* startingSignal;
      const caller = yield* service.ensureReady({ projectId, onProgress }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* untilCount(count, "starts");
      yield* Fiber.interrupt(caller);
      yield* fs.writeFileString(path.join(dir, "go"), "");

      const ready = yield* service.ensureReady({ projectId });
      assert.equal(ready?.runtimeId, runtimeId);
      assert.equal(yield* count("starts"), 1);
      assert.equal((yield* service.getProjectRuntime(projectId))?.state?.state, "running");
    }),
  ),
);

it.live("cancelling a start ends it; a waiting turn fails, a person's Start does not", () =>
  scenario(
    {
      commands: (dir) => ({
        start: `echo x >> ${dir}/starts; echo 'pulling image'; exec sleep 600`,
      }),
    },
    ({ service }) =>
      Effect.gen(function* () {
        const progress = yield* service.streamStates.pipe(
          Stream.map((states) => states[0]?.progress),
          Stream.filter((line) => line !== undefined),
          Stream.runHead,
          Effect.forkChild,
        );
        const turn = yield* service.ensureReady({ projectId }).pipe(Effect.forkChild);
        const person = yield* service.start(projectId).pipe(Effect.forkChild);
        assert.equal(Option.getOrUndefined(yield* Fiber.join(progress)), "pulling image");

        const stopped = yield* service.cancelStart(projectId);
        assert.equal(stopped.state, "stopped");
        assert.isUndefined(stopped.progress);

        const error = yield* Effect.flip(Fiber.join(turn));
        assert.instanceOf(error, RuntimeCommandError);
        if (error._tag === "RuntimeCommandError") assert.equal(error.step, "start");
        assert.include(error.message, "cancelled");
        yield* Fiber.join(person);
        assert.equal((yield* service.getProjectRuntime(projectId))?.state?.state, "stopped");
      }),
  ),
);

it.live("a cancel that arrives after the start finished stops nothing", () =>
  scenario({}, ({ service, count }) =>
    Effect.gen(function* () {
      yield* service.ensureReady({ projectId });
      const state = yield* service.cancelStart(projectId);
      assert.equal(state.state, "running");
      assert.equal(yield* count("stops"), 0);
    }),
  ),
);

it.live("check during a start reports starting and runs no status", () =>
  scenario({ commands: (dir) => slowStart(dir, `touch ${dir}/up`) }, ({ service, dir, count }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { started, onProgress } = yield* startingSignal;
      const caller = yield* service.ensureReady({ projectId, onProgress }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* untilCount(count, "starts");

      const before = yield* count("statuses");
      const checked = yield* service.check(projectId);
      assert.equal(checked.state, "starting");
      assert.equal(yield* count("statuses"), before);

      yield* fs.writeFileString(path.join(dir, "go"), "");
      yield* Fiber.join(caller);
    }),
  ),
);

it.live("concurrent callers share one failing start", () =>
  scenario(
    { commands: (dir) => ({ start: `echo x >> ${dir}/starts; sleep 0.3; exit 1` }) },
    ({ service, count }) =>
      Effect.gen(function* () {
        const [first, second] = yield* Effect.all(
          [
            Effect.flip(service.ensureReady({ projectId })),
            Effect.flip(service.ensureReady({ projectId })),
          ],
          { concurrency: "unbounded" },
        );
        assert.instanceOf(first, RuntimeCommandError);
        assert.instanceOf(second, RuntimeCommandError);
        assert.equal(first.message, second.message);
        assert.equal(yield* count("starts"), 1);
        assert.equal((yield* service.getProjectRuntime(projectId))?.state?.state, "error");
      }),
  ),
);

it.live("isRunning ignores matches past 16 KiB", () =>
  scenario(
    {
      commands: () => ({ status: "head -c 20000 /dev/zero | tr '\\000' x; echo running" }),
    },
    ({ service }) =>
      Effect.gen(function* () {
        assert.equal((yield* service.check(projectId)).state, "stopped");
      }),
  ),
);

it.live("streamStates emits only when the state changes", () =>
  scenario({}, ({ service, dir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const firstState = yield* Deferred.make<void>();
      const collector = yield* service.streamStates.pipe(
        Stream.filter((states) => states.length > 0),
        Stream.tap(() => Deferred.succeed(firstState, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      // Subscribing starts a refresh of its own; wait for it so the refreshes below never skip a held lock.
      yield* Deferred.await(firstState);
      yield* service.refresh;
      yield* service.refresh;
      yield* fs.writeFileString(path.join(dir, "up"), "");
      yield* service.refresh;
      const emissions = yield* Fiber.join(collector);
      assert.deepEqual(
        emissions.map((states) => states.map((entry) => entry.state)),
        [["stopped"], ["running"]],
      );
    }),
  ),
);

it.live("ensureReady never starts a stopped runtime no person has started for the project", () =>
  scenario({ approvals: {} }, ({ service, count }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(service.ensureReady({ projectId }));
      assert.instanceOf(error, RuntimeStartNotApprovedError);
      if (error._tag === "RuntimeStartNotApprovedError") {
        assert.equal(error.code, "t3_runtime_start_not_approved");
      }
      assert.equal(yield* count("starts"), 0);
    }),
  ),
);

const personMessage = {
  type: "message.dispatch",
  threadId: messageThreadId,
  text: "hello",
  attachments: [],
} as unknown as OrchestrationV2Command;

const removeUp = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.remove(path.join(dir, "up"));
  });

const reasonOf = <A, E>(effect: Effect.Effect<A, E, never>) =>
  Effect.flip(effect).pipe(
    Effect.orDie,
    Effect.map((error) => {
      assert.instanceOf(error, RuntimeStartNotApprovedError);
      return (error as RuntimeStartNotApprovedError).reason;
    }),
  );

it.live(
  "once a person starts a runtime, ensureReady starts it again after it stops on its own",
  () =>
    scenario({ approvals: {} }, ({ dir, service, count }) =>
      Effect.gen(function* () {
        const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
        yield* writes.start(projectId);
        yield* removeUp(dir);
        assert.equal((yield* service.ensureReady({ projectId }))?.runtimeId, runtimeId);
        assert.equal(yield* count("starts"), 2);
      }),
    ),
);

it.live("a person's message approves the runtime, and a guest's message does not", () =>
  scenario({ approvals: {} }, ({ service, count }) =>
    Effect.gen(function* () {
      const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
      const message = {
        type: "message.dispatch",
        threadId: messageThreadId,
        text: "hello",
        attachments: [],
      } as unknown as OrchestrationV2Command;
      yield* writes.withClientCommandApproval(
        { ...message, guestMessageId: "guest-1" } as never,
        Effect.void,
      );
      assert.instanceOf(
        yield* Effect.flip(service.ensureReady({ projectId })),
        RuntimeStartNotApprovedError,
      );
      yield* writes.withClientCommandApproval(message, Effect.void);
      assert.equal((yield* service.ensureReady({ projectId }))?.runtimeId, runtimeId);
      assert.equal(yield* count("starts"), 1);
    }),
  ),
);

it.live("the MCP start refuses a runtime no person approved", () =>
  scenario({ approvals: {} }, ({ service, count }) =>
    Effect.gen(function* () {
      assert.equal(yield* reasonOf(service.start(projectId)), "not-approved");
      assert.equal(yield* count("starts"), 0);
    }),
  ),
);

it.live("a changed command asks again", () =>
  scenario({ approvals: {} }, ({ dir, service, count, setResolution }) =>
    Effect.gen(function* () {
      const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
      yield* writes.start(projectId);
      yield* removeUp(dir);
      const held = yield* service.getProjectRuntime(projectId);
      if (held?.resolution.kind !== "runtime") return assert.fail("expected a runtime");
      const { runtime } = held.resolution;
      setResolution({
        ...held.resolution,
        runtime: { ...runtime, start: { args: sh(`echo x >> ${dir}/starts; touch ${dir}/up; :`) } },
      });
      assert.equal(yield* reasonOf(service.ensureReady({ projectId })), "definition-changed");
      assert.equal(yield* count("starts"), 1);
    }),
  ),
);

const definitionScenario = (
  detectRelative: string,
  body: (context: {
    readonly dir: string;
    readonly projectRoot: string;
    readonly service: RuntimeService["Service"];
    readonly count: (file: string) => Effect.Effect<number>;
  }) => Effect.Effect<
    void,
    PlatformError.PlatformError | RuntimeError,
    | FileSystem.FileSystem
    | Path.Path
    | RuntimeService
    | RuntimeStartApprovalWrites.RuntimeStartApprovalWrites
  >,
) =>
  scenario({ approvals: {} }, ({ dir, service, count, setResolution }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const projectRoot = path.join(dir, "app");
      const detectPath = path.join(projectRoot, detectRelative);
      yield* fs.makeDirectory(path.dirname(detectPath), { recursive: true });
      yield* fs.writeFileString(detectPath, "{}");
      yield* fs.writeFileString(path.join(path.dirname(detectPath), "Dockerfile"), "FROM a");
      yield* fs.writeFileString(path.join(projectRoot, "README.md"), "one");
      const held = yield* service.getProjectRuntime(projectId);
      if (held?.resolution.kind !== "runtime") return assert.fail("expected a runtime");
      setResolution({ ...held.resolution, detectPath });
      const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
      yield* writes.start(projectId);
      yield* removeUp(dir);
      yield* body({ dir, projectRoot, service, count });
    }),
  );

it.live("a changed sibling of the definition file asks again", () =>
  definitionScenario(".devcontainer/devcontainer.json", ({ dir, service, count }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.writeFileString(path.join(dir, "app/.devcontainer/Dockerfile"), "FROM b");
      assert.equal(yield* reasonOf(service.ensureReady({ projectId })), "definition-changed");
      const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
      yield* writes.withClientCommandApproval(personMessage, Effect.void);
      assert.equal((yield* service.ensureReady({ projectId }))?.runtimeId, runtimeId);
      assert.equal(yield* count("starts"), 2);
    }),
  ),
);

it.live("a root-level definition file ignores the rest of the project root", () =>
  definitionScenario(".devcontainer.json", ({ projectRoot, service, count }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.writeFileString(path.join(projectRoot, "README.md"), "two");
      assert.equal((yield* service.ensureReady({ projectId }))?.runtimeId, runtimeId);
      assert.equal(yield* count("starts"), 2);
    }),
  ),
);

it.live("over the cap, only names and sizes count", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-cap-" });
    for (let index = 0; index < 65; index += 1) {
      yield* fs.writeFileString(
        path.join(folder, `file-${String(index).padStart(2, "0")}`),
        "aaaa",
      );
    }
    yield* scenario({ approvals: {} }, ({ service }) =>
      Effect.gen(function* () {
        const held = yield* service.getProjectRuntime(projectId);
        if (held?.resolution.kind !== "runtime") return assert.fail("expected a runtime");
        const reads = yield* RuntimeStartApprovals.RuntimeStartApprovals;
        const input = {
          runtime: held.resolution.runtime,
          projectRoot: path.join(folder, "root"),
          detectPath: folder,
        };
        const before = yield* reads.fingerprint(input);
        yield* fs.writeFileString(path.join(folder, "file-00"), "bbbb");
        assert.equal(yield* reads.fingerprint(input), before);
        yield* fs.writeFileString(path.join(folder, "file-00"), "bbbbb");
        assert.notEqual(yield* reads.fingerprint(input), before);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a person's Stop sticks until a person starts it or sends a message", () =>
  scenario({ approvals: {} }, ({ service, count }) =>
    Effect.gen(function* () {
      const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
      yield* writes.start(projectId);
      yield* service.stop(projectId, "person");
      assert.equal(yield* reasonOf(service.ensureReady({ projectId })), "stopped-by-person");
      assert.equal(yield* count("starts"), 1);
      assert.equal((yield* service.getProjectRuntime(projectId))?.state?.stoppedBy, "person");
      assert.equal(yield* reasonOf(service.start(projectId)), "stopped-by-person");
      yield* writes.withClientCommandApproval(personMessage, Effect.void);
      assert.equal((yield* service.ensureReady({ projectId }))?.runtimeId, runtimeId);
      assert.equal(yield* count("starts"), 2);
    }),
  ),
);

it.live("an agent's stop blocks automatic starts, and its own start clears it", () =>
  scenario({ approvals: {} }, ({ dir, service, count }) =>
    Effect.gen(function* () {
      const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
      yield* writes.start(projectId);
      yield* service.stop(projectId, "agent");
      assert.equal(yield* reasonOf(service.ensureReady({ projectId })), "stopped-by-agent");
      yield* service.start(projectId);
      assert.equal(yield* count("starts"), 2);
      yield* removeUp(dir);
      assert.equal((yield* service.ensureReady({ projectId }))?.runtimeId, runtimeId);
      assert.equal(yield* count("starts"), 3);
    }),
  ),
);

it.live("a Stop survives a server restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dbPath = path.join(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-stops-" }),
      "state.sqlite",
    );
    const dir = path.join(path.dirname(dbPath), "scenario");
    yield* fs.makeDirectory(dir);
    yield* scenario({ dir, approvals: { dbPath } }, ({ service }) =>
      Effect.gen(function* () {
        const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
        yield* writes.start(projectId);
        yield* service.stop(projectId, "person");
      }),
    );
    yield* scenario({ dir, approvals: { dbPath } }, ({ service, count }) =>
      Effect.gen(function* () {
        assert.equal(yield* reasonOf(service.ensureReady({ projectId })), "stopped-by-person");
        assert.equal(yield* count("starts"), 1);
        assert.equal((yield* service.getProjectRuntime(projectId))?.state?.stoppedBy, "person");
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a rejected command removes the approval it created", () =>
  scenario({ approvals: {} }, ({ service }) =>
    Effect.gen(function* () {
      const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
      assert.equal(
        yield* Effect.flip(
          writes.withClientCommandApproval(personMessage, Effect.fail("rejected")),
        ),
        "rejected",
      );
      assert.equal(yield* reasonOf(service.ensureReady({ projectId })), "not-approved");
    }),
  ),
);

it.live(
  "a rejected command keeps the approval that was already there and restores a person's stop",
  () =>
    scenario({ approvals: {} }, ({ service, count }) =>
      Effect.gen(function* () {
        const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
        yield* writes.start(projectId);
        yield* service.stop(projectId, "person");
        yield* Effect.flip(
          writes.withClientCommandApproval(personMessage, Effect.fail("rejected")),
        );
        assert.equal(yield* reasonOf(service.ensureReady({ projectId })), "stopped-by-person");
        yield* writes.withClientCommandApproval(personMessage, Effect.void);
        assert.equal((yield* service.ensureReady({ projectId }))?.runtimeId, runtimeId);
        assert.equal(yield* count("starts"), 2);
      }),
    ),
);

it.live("launching a thread approves the runtime", () =>
  scenario({ approvals: {} }, ({ service, count }) =>
    Effect.gen(function* () {
      const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
      yield* writes.withLaunchApproval({ projectId }, Effect.void);
      assert.equal((yield* service.ensureReady({ projectId }))?.runtimeId, runtimeId);
      assert.equal(yield* count("starts"), 1);
    }),
  ),
);

it.live("a person acting in a host thread never approves the runtime", () =>
  scenario({ approvals: {} }, ({ service, count }) =>
    Effect.gen(function* () {
      const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
      yield* writes.withClientCommandApproval(
        { ...personMessage, threadId: hostThreadId } as OrchestrationV2Command,
        Effect.void,
      );
      yield* writes.withClientCommandApproval(
        {
          type: "thread.create",
          threadId: ThreadId.make("thread-new-host"),
          projectId,
          runIn: "host",
        } as unknown as OrchestrationV2Command,
        Effect.void,
      );
      yield* writes.withLaunchApproval({ projectId, runIn: "host" }, Effect.void);
      yield* writes.withLaunchApproval({ projectId, threadId: hostThreadId }, Effect.void);
      assert.equal(yield* reasonOf(service.ensureReady({ projectId })), "not-approved");
      assert.equal(yield* count("starts"), 0);
    }),
  ),
);

it.live("the not-approved message names the environment and no web-only UI", () =>
  scenario({ approvals: {} }, ({ service }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(service.ensureReady({ projectId }));
      assert.include(error.message, "Build box");
      assert.notInclude(error.message, "Runtime tab");
      assert.notInclude(error.message, "thread details");
    }),
  ),
);

it.live("a running runtime is used without an approval", () =>
  scenario({ running: true, approvals: {} }, ({ service, count }) =>
    Effect.gen(function* () {
      assert.equal((yield* service.ensureReady({ projectId }))?.runtimeId, runtimeId);
      assert.equal(yield* count("starts"), 0);
    }),
  ),
);

it.live("an approval survives a server restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-approvals-" });
    const dbPath = path.join(folder, "state.sqlite");
    const dir = path.join(folder, "scenario");
    yield* fs.makeDirectory(dir);
    yield* scenario({ dir, approvals: { dbPath } }, ({ dir }) =>
      Effect.gen(function* () {
        const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
        yield* writes.start(projectId);
        yield* removeUp(dir);
      }),
    );
    yield* scenario({ dir, approvals: { dbPath } }, ({ service, count }) =>
      Effect.gen(function* () {
        assert.equal((yield* service.ensureReady({ projectId }))?.runtimeId, runtimeId);
        assert.equal(yield* count("starts"), 2);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "removing a runtime from settings withdraws its approval, so adding it back asks again",
  () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettings>();
      const pulls = yield* Queue.unbounded<void>();
      let pushes = 0;
      let pullsTaken = 0;
      // A pull after an element means the approvals have caught up with it.
      const pushSettings = Effect.fn("pushSettings")(function* (next: ServerSettings) {
        pushes += 1;
        yield* Queue.offer(changes, next);
        while (pullsTaken < pushes + 1) {
          yield* Queue.take(pulls);
          pullsTaken += 1;
        }
      });
      const settings = (runtime: ProjectRuntimeConfig) =>
        Layer.effect(
          ServerSettingsService,
          Effect.map(ServerSettingsService, (base) =>
            ServerSettingsService.of({
              ...base,
              subscribeChanges: Effect.succeed(
                Stream.fromEffectRepeat(
                  Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
                ),
              ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSettingsService.layerTest({ runtimes: { [runtimeId]: runtime } })),
        );
      yield* scenario({ approvals: {}, settings }, ({ service }) =>
        Effect.gen(function* () {
          const writes = yield* RuntimeStartApprovalWrites.RuntimeStartApprovalWrites;
          yield* writes.start(projectId);
          yield* service.stop(projectId, "person");
          const current = yield* (yield* ServerSettingsService).getSettings;
          yield* pushSettings({ ...current, runtimes: {} });
          yield* pushSettings(current);
          assert.equal(yield* reasonOf(service.ensureReady({ projectId })), "not-approved");
        }),
      );
    }),
);

const itScenario = <A, E>(
  name: string,
  body: Parameters<typeof scenario<A, E>>[1],
  options: Parameters<typeof scenario>[0] = {},
) => it.effect(name, () => scenario({ running: true, ...options }, body));

itScenario(
  "knownTargets lists the resolved target with its last state and runs nothing",
  ({ dir, service, count }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      assert.deepEqual(yield* service.knownTargets, []);
      yield* service.refresh;
      const statuses = yield* count("statuses");
      const targets = yield* service.knownTargets;
      assert.deepEqual(
        targets.map(({ runtimeId: id, runtime, projectRoot, projectTitle, state }) => ({
          id,
          displayName: runtime.displayName,
          projectRoot,
          projectTitle,
          state,
        })),
        [
          {
            id: runtimeId,
            displayName: "Test runtime",
            projectRoot: path.join(dir, "app"),
            projectTitle: projectId,
            state: "running",
          },
        ],
      );
      assert.equal(yield* count("statuses"), statuses);
    }),
);

itScenario(
  "a second ensureReady inside the ready window skips the status command",
  ({ service, count }) =>
    Effect.gen(function* () {
      yield* service.ensureReady({ projectId });
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("statuses"), 1);
    }),
);

itScenario(
  "ensureReady runs the status command again once the ready window has passed",
  ({ service, count }) =>
    Effect.gen(function* () {
      yield* service.ensureReady({ projectId });
      yield* TestClock.adjust("4999 millis");
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("statuses"), 1);
      yield* TestClock.adjust("1 millis");
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("statuses"), 2);
    }),
);

itScenario(
  "a repeated ensureReady runs no path check and reports no checkingPaths",
  ({ service, count }) =>
    Effect.gen(function* () {
      const tags: Array<string> = [];
      const onProgress = (event: { readonly _tag: string }) =>
        Effect.sync(() => void tags.push(event._tag));
      yield* service.ensureReady({ projectId, onProgress });
      const tagsAfterFirst = tags.length;
      const second = yield* service.ensureReady({ projectId, onProgress });
      assert.equal(yield* count("checks"), 1);
      assert.equal(tags.length, tagsAfterFirst);
      assert.deepEqual(second?.pathCheck.problems, []);
    }),
);

itScenario("a cached path check outlives the ready window", ({ service, count }) =>
  Effect.gen(function* () {
    yield* service.ensureReady({ projectId });
    yield* TestClock.adjust("6 seconds");
    yield* service.ensureReady({ projectId });
    assert.equal(yield* count("statuses"), 2);
    assert.equal(yield* count("checks"), 1);
  }),
);

itScenario("a path check is not cached for different extra paths", ({ service, count, dir }) =>
  Effect.gen(function* () {
    yield* service.ensureReady({ projectId });
    yield* service.ensureReady({
      projectId,
      extraPaths: [{ label: "claudeHome", hostPath: dir }],
    });
    assert.equal(yield* count("checks"), 2);
  }),
);

itScenario("the start RPC ends the ready session", ({ service, count }) =>
  Effect.gen(function* () {
    yield* service.ensureReady({ projectId });
    yield* service.ensureReady({ projectId });
    assert.equal(yield* count("statuses"), 1);
    yield* service.start(projectId);
    yield* service.ensureReady({ projectId });
    assert.equal(yield* count("statuses"), 3);
    assert.equal(yield* count("checks"), 2);
  }),
);

itScenario(
  "the stop RPC ends the ready session and the next ensureReady starts again",
  ({ service, count }) =>
    Effect.gen(function* () {
      yield* service.ensureReady({ projectId });
      yield* service.ensureReady({ projectId });
      yield* service.stop(projectId, "person");
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("stops"), 1);
      assert.equal(yield* count("starts"), 1);
      assert.equal(yield* count("checks"), 2);
    }),
);

itScenario(
  "a runtime failure exit ends the ready session",
  ({ service, count }) =>
    Effect.gen(function* () {
      yield* service.ensureReady({ projectId });
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("checks"), 1);
      yield* Effect.flip(
        service.reportExecExit({ projectId, code: 125, stderr: "gone", markerSeen: false }),
      );
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("checks"), 2);
    }),
  { exec: { failureExitCode: 125 } },
);

itScenario(
  "a status that reports the runtime stopped ends the ready session",
  ({ service, count, dir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* service.ensureReady({ projectId });
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("statuses"), 1);
      yield* fs.remove(path.join(dir, "up"));
      yield* service.check(projectId);
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("statuses"), 4);
      assert.equal(yield* count("starts"), 1);
      assert.equal(yield* count("checks"), 2);
    }),
);

itScenario(
  "a settings change that replaces the runtime ends the ready session",
  ({ service, count, replaceRuntime }) =>
    Effect.gen(function* () {
      yield* service.ensureReady({ projectId });
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("statuses"), 1);
      yield* replaceRuntime;
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("statuses"), 2);
      assert.equal(yield* count("checks"), 2);
    }),
);

itScenario(
  "reportWorktreeChange makes the next ensureReady check the paths again without a new status",
  ({ service, count }) =>
    Effect.gen(function* () {
      yield* service.ensureReady({ projectId });
      yield* service.reportWorktreeChange(projectId);
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("checks"), 2);
      assert.equal(yield* count("statuses"), 1);
    }),
);

itScenario(
  "a passing path check records when it ran and how many paths it checked",
  ({ service }) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("1 hour");
      yield* service.ensureReady({ projectId });
      const pathCheck = (yield* service.getProjectRuntime(projectId))?.state?.pathCheck;
      assert.equal(pathCheck?.status, "ok");
      assert.equal(pathCheck?.checkedAt, "1970-01-01T01:00:00.000Z");
      assert.isAbove(pathCheck?.checkedCount ?? 0, 0);
      assert.deepEqual(pathCheck?.problems, []);
    }),
);

itScenario("a failed path check records the failing entries", ({ service, dir }) =>
  Effect.gen(function* () {
    const hostPath = `${dir}/does-not-exist`;
    yield* Effect.flip(
      service.ensureReady({ projectId, extraPaths: [{ label: "claudeHome", hostPath }] }),
    );
    const pathCheck = (yield* service.getProjectRuntime(projectId))?.state?.pathCheck;
    assert.equal(pathCheck?.status, "failed");
    assert.isString(pathCheck?.checkedAt);
    assert.isAbove(pathCheck?.checkedCount ?? 0, 0);
    assert.deepEqual(
      pathCheck?.problems?.map((problem) => [problem.label, problem.hostPath]),
      [["claudeHome", hostPath]],
    );
  }),
);

itScenario(
  "a failed path check is never cached and ends the ready session",
  ({ service, count, dir }) =>
    Effect.gen(function* () {
      const missing = {
        projectId,
        extraPaths: [{ label: "claudeHome" as const, hostPath: `${dir}/does-not-exist` }],
      };
      yield* service.ensureReady({ projectId });
      yield* Effect.flip(service.ensureReady(missing));
      yield* Effect.flip(service.ensureReady(missing));
      assert.equal(yield* count("checks"), 3);
      yield* service.ensureReady({ projectId });
      assert.equal(yield* count("checks"), 4);
      assert.equal(yield* count("statuses"), 3);
    }),
);

const makeHostHome = (dir: string, folder: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = path.join(dir, "host-home", folder);
    yield* fs.makeDirectory(home, { recursive: true });
    return home;
  });

itScenario(
  "a default Codex home the runtime cannot see is a warning, and is checked once",
  ({ service, count, dir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hostPath = yield* makeHostHome(dir, ".codex");
      yield* fs.makeDirectory(path.join(dir, "runtime-home"));
      const first = yield* service.ensureReady({ projectId, defaultHome: "codexHome" });
      assert.deepEqual(first?.pathCheck.problems, []);
      assert.deepEqual(first?.pathCheck.unsharedHomes, [
        { label: "codexHome", hostPath, runtimePath: "~/.codex", problem: "missing" },
      ]);
      const second = yield* service.ensureReady({ projectId, defaultHome: "codexHome" });
      assert.deepEqual(second?.pathCheck.unsharedHomes, first?.pathCheck.unsharedHomes);
      assert.equal(yield* count("checks"), 1);
    }),
  { runtimeHome: "runtime-home" },
);

itScenario(
  "a default Claude home the runtime shares gives no warning",
  ({ service, dir }) =>
    Effect.gen(function* () {
      yield* makeHostHome(dir, ".claude");
      const ready = yield* service.ensureReady({ projectId, defaultHome: "claudeHome" });
      assert.deepEqual(ready?.pathCheck.problems, []);
      assert.isUndefined(ready?.pathCheck.unsharedHomes);
    }),
  { runtimeHome: "host-home" },
);

const unknownProjectId = ProjectId.make("project-unknown");
const dev = PROJECT_RUNTIME_PRESETS.find((preset) => preset.id === "dev")!.runtime;

const checkScenario = <A, E, R>(
  options: {
    readonly status: (dir: string) => string;
    readonly runtimes?: Record<string, ProjectRuntimeConfig>;
  },
  body: (context: {
    readonly projectRoot: string;
    readonly service: RuntimeService["Service"];
    readonly count: (file: string) => Effect.Effect<number>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-check-" }),
    );
    const projectRoot = path.join(dir, "app");
    yield* fs.makeDirectory(projectRoot);
    const runtime: ProjectRuntimeConfig = {
      displayName: "Test runtime",
      status: { args: sh(options.status(dir)), runningPattern: "running" },
      start: { args: sh(`echo x >> ${dir}/starts`) },
      exec: { args: ["env"], cwd: "args" },
    };
    const count = (file: string) =>
      fs.readFileString(path.join(dir, file)).pipe(
        Effect.map((text) => text.split("\n").filter((line) => line !== "").length),
        Effect.orElseSucceed(() => 0),
      );
    const settingsLayer = ServerSettingsService.layerTest({
      runtimes: options.runtimes ?? { [runtimeId]: runtime },
    });
    const layer = runtimeServiceLayer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          resolverLayer.pipe(
            Layer.provide(Layer.mergeAll(T3ProjectFileLoaderModule.layer, settingsLayer)),
          ),
          settingsLayer,
          RuntimeStartApprovals.layer,
          buildBoxEnvironment,
          ServerConfig.layerTest(dir, { prefix: "t3-runtime-check-config-" }),
          processRunnerLayer,
          idlePortRelay,
        ),
      ),
      Layer.provideMerge(layerStores(SqlitePersistence.layerMemory, projectRoot)),
    );
    return yield* Effect.gen(function* () {
      const service = yield* RuntimeService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(serverConfig.attachmentsDir, { recursive: true });
      return yield* body({ projectRoot, service, count });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const runningStatus = (dir: string) => `echo x >> ${dir}/statuses; echo running`;
const stoppedStatus = (dir: string) => `echo x >> ${dir}/statuses; echo stopped`;

it.live("checkRuntime with an unknown runtime id is NotConfigured and runs no command", () =>
  checkScenario({ status: runningStatus }, ({ service, count }) =>
    Effect.gen(function* () {
      const result = yield* service.checkRuntime({
        runtimeId: "other" as ProjectRuntimeId,
        projectId,
        checkPaths: true,
      });
      assert.deepEqual(result, { status: { _tag: "NotConfigured" } });
      assert.equal(yield* count("statuses"), 0);
    }),
  ),
);

it.live("checkRuntime on a running runtime returns the checked paths and never starts it", () =>
  checkScenario({ status: runningStatus }, ({ service, count }) =>
    Effect.gen(function* () {
      const result = yield* service.checkRuntime({ runtimeId, projectId, checkPaths: true });
      assert.equal(result.status._tag, "Running");
      assert.equal(result.pathCheck?._tag, "Checked");
      if (result.pathCheck?._tag === "Checked") {
        assert.isTrue(result.pathCheck.ok);
        assert.isAbove(result.pathCheck.checkedCount, 0);
      }
      assert.equal(yield* count("starts"), 0);
    }),
  ),
);

it.live("checkRuntime without checkPaths returns only the status", () =>
  checkScenario({ status: runningStatus }, ({ service }) =>
    Effect.gen(function* () {
      const result = yield* service.checkRuntime({ runtimeId, projectId, checkPaths: false });
      assert.deepEqual(result, { status: { _tag: "Running" } });
    }),
  ),
);

it.live("checkRuntime on a stopped runtime skips the path check and never starts it", () =>
  checkScenario({ status: stoppedStatus }, ({ service, count }) =>
    Effect.gen(function* () {
      const result = yield* service.checkRuntime({ runtimeId, projectId, checkPaths: true });
      assert.deepEqual(result, {
        status: { _tag: "Stopped" },
        pathCheck: { _tag: "SkippedNotRunning" },
      });
      assert.equal(yield* count("starts"), 0);
    }),
  ),
);

it.live("checkRuntime with a failing status returns Failed capped to the last 2 KB", () =>
  checkScenario(
    { status: () => `yes x | head -c 5000 >&2; echo END-MARKER >&2; exit 3` },
    ({ service, count }) =>
      Effect.gen(function* () {
        const result = yield* service.checkRuntime({ runtimeId, projectId, checkPaths: true });
        assert.equal(result.status._tag, "Failed");
        if (result.status._tag === "Failed") {
          assert.isAtMost(result.status.detail.length, 2048);
          assert.include(result.status.detail, "END-MARKER");
          assert.equal(result.status.exitCode, 3);
        }
        assert.equal(result.pathCheck?._tag, "SkippedStatusFailed");
        assert.equal(yield* count("starts"), 0);
      }),
  ),
);

it.live("detectRuntime returns NoMatch, then Matched with the path once it exists", () =>
  checkScenario(
    { status: runningStatus, runtimes: { [runtimeId]: dev } },
    ({ service, projectRoot }) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* service.detectRuntime(projectId), { _tag: "NoMatch" });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(projectRoot, ".devcontainer"));
        const marker = path.join(projectRoot, ".devcontainer/devcontainer.json");
        yield* fs.writeFileString(marker, "{}");
        assert.deepEqual(yield* service.detectRuntime(projectId), {
          _tag: "Matched",
          runtimeId,
          detectPath: marker,
        });
      }),
  ),
);

it.live("detectRuntime returns ProjectNotFound for an unknown project", () =>
  checkScenario({ status: runningStatus, runtimes: { [runtimeId]: dev } }, ({ service }) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* service.detectRuntime(unknownProjectId), {
        _tag: "ProjectNotFound",
      });
    }),
  ),
);

const portsScript = (dir: string, output = "printf '3001 https://app.test\\n'") =>
  `echo x >> ${dir}/ports; ${output}`;

it.live("a running runtime's publishedPorts lists its ports for the project", () =>
  scenario({ running: true, commands: (dir) => ({ ports: portsScript(dir) }) }, ({ service }) =>
    Effect.gen(function* () {
      yield* service.refresh;
      assert.deepEqual(yield* service.publishedPorts, [
        { projectId, runtimeId, port: 3001, url: "https://app.test" },
      ]);
    }),
  ),
);

it.live("a second publishedPorts call within the cache window does not rerun the command", () =>
  scenario(
    { running: true, commands: (dir) => ({ ports: portsScript(dir) }) },
    ({ service, count }) =>
      Effect.gen(function* () {
        yield* service.refresh;
        yield* service.publishedPorts;
        yield* service.publishedPorts;
        assert.equal(yield* count("ports"), 1);
      }),
  ),
);

it.live("a stopped runtime runs no ports command", () =>
  scenario(
    { running: false, commands: (dir) => ({ ports: portsScript(dir) }) },
    ({ service, count }) =>
      Effect.gen(function* () {
        yield* service.refresh;
        assert.deepEqual(yield* service.publishedPorts, []);
        assert.equal(yield* count("ports"), 0);
      }),
  ),
);

it.live("a failing ports command gives no ports and leaves the runtime running", () =>
  scenario(
    { running: true, commands: (dir) => ({ ports: portsScript(dir, "echo 3001; exit 1") }) },
    ({ service, count }) =>
      Effect.gen(function* () {
        yield* service.refresh;
        assert.deepEqual(yield* service.publishedPorts, []);
        assert.equal(yield* count("ports"), 1);
        const held = yield* service.getProjectRuntime(projectId);
        assert.equal(held?.state?.state, "running");
      }),
  ),
);

const recordingPortRelay = () => {
  const closed: Array<string> = [];
  const forwarded: Array<{
    readonly key: string;
    readonly port: number;
    readonly running: boolean;
  }> = [];
  const layer = Layer.succeed(
    RuntimePortRelay,
    RuntimePortRelay.of({
      closeRuntime: (key) => Effect.sync(() => void closed.push(key)),
      forward: (input) =>
        input.isRunning.pipe(
          Effect.map(
            (running) => void forwarded.push({ key: input.key, port: input.port, running }),
          ),
        ),
    }),
  );
  return { closed, forwarded, layer };
};

it.live("a runtime leaving running closes its port forwards", () => {
  const relay = recordingPortRelay();
  return scenario({ running: true, portRelay: relay.layer }, ({ dir, service }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* service.refresh;
      yield* service.stop(projectId, "person");
      assert.include(relay.closed, `${runtimeId}\0${path.join(dir, "app")}`);
    }),
  );
});

it.live("a runtime key dropped on refresh closes its port forwards", () => {
  const relay = recordingPortRelay();
  return scenario({ running: true, portRelay: relay.layer }, ({ dir, service, setResolution }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* service.refresh;
      setResolution({ kind: "host", source: "auto" });
      yield* service.refresh;
      assert.include(relay.closed, `${runtimeId}\0${path.join(dir, "app")}`);
    }),
  );
});

it.live("forwardPort forwards only a listened, unpublished port of a running runtime", () => {
  const relay = recordingPortRelay();
  return scenario(
    {
      running: true,
      portRelay: relay.layer,
      commands: (dir) => ({ ports: portsScript(dir, "echo 8080") }),
      exec: { args: sh(`cat <<'EOF'\n${procNetTcpFixture}\nEOF`) },
    },
    ({ dir, service, setResolution }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const projectRoot = path.join(dir, "app");
        yield* service.refresh;
        yield* service.forwardPort({ projectId, port: 5173 });
        yield* service.forwardPort({ projectId, port: 4000 });
        yield* service.forwardPort({ projectId, port: 8080 });
        yield* service.stop(projectId, "person");
        yield* service.forwardPort({ projectId, port: 3001 });
        assert.deepEqual(relay.forwarded, [
          { key: `${runtimeId}\0${projectRoot}`, port: 5173, running: true },
        ]);

        setResolution({
          kind: "missing",
          runtimeId: "gone",
          from: "settings",
          reason: "not-configured",
        });
        yield* service.forwardPort({ projectId, port: 3001 });
        assert.isUndefined(yield* service.runState("gone", projectRoot));
        assert.lengthOf(relay.forwarded, 1);
      }),
  );
});

const procNetTcpFixture = [
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
  "   0: 0100007F:0BB9 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 10001 1",
  "   1: 00000000:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 10002 1",
  "   2: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 10003 1",
  "   3: 0100007F:0FA0 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 10004 1",
  "   4: 0A0A0A0A:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 10005 1",
].join("\n");

const listenersScenario = <A, E>(
  options: {
    readonly running?: boolean;
    readonly failPorts?: ReadonlyArray<number>;
  },
  body: (context: {
    readonly service: RuntimeService["Service"];
    readonly count: (file: string) => Effect.Effect<number>;
    readonly forwardedPorts: ReadonlyArray<number>;
  }) => Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-listeners-" });
    const forwardedPorts: Array<number> = [];
    const portRelay = Layer.succeed(
      RuntimePortRelay,
      RuntimePortRelay.of({
        closeRuntime: () => Effect.void,
        forward: ({ port }) => {
          if (options.failPorts?.includes(port)) {
            return Effect.fail(
              new RuntimePortForwardError({
                port,
                runtimeDisplayName: "Test runtime",
                reason: "port-in-use",
              }),
            );
          }
          return Effect.sync(() => void forwardedPorts.push(port));
        },
      }),
    );
    return yield* scenario(
      {
        ...options,
        dir,
        portRelay,
        commands: () => ({ ports: portsScript(dir, "echo 3001") }),
        exec: {
          args: sh(`echo x >> ${dir}/listens; cat <<'EOF'\n${procNetTcpFixture}\nEOF`),
        },
      },
      ({ service, count }) => body({ service, count, forwardedPorts }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.live("forwardedPorts forwards each container listener except published ones", () =>
  listenersScenario({ running: true }, ({ service, forwardedPorts }) =>
    Effect.gen(function* () {
      yield* service.refresh;
      assert.deepEqual(yield* service.forwardedPorts, [
        { projectId, runtimeId, port: 5173 },
        { projectId, runtimeId, port: 8080 },
      ]);
      assert.deepEqual(forwardedPorts, [5173, 8080]);
    }),
  ),
);

it.live("forwardedPorts leaves out a port the relay can't take", () =>
  listenersScenario({ running: true, failPorts: [8080] }, ({ service }) =>
    Effect.gen(function* () {
      yield* service.refresh;
      assert.deepEqual(yield* service.forwardedPorts, [{ projectId, runtimeId, port: 5173 }]);
    }),
  ),
);

it.live("a second forwardedPorts call within the cache window runs no second exec", () =>
  listenersScenario({ running: true }, ({ service, count }) =>
    Effect.gen(function* () {
      yield* service.refresh;
      yield* service.forwardedPorts;
      yield* service.forwardedPorts;
      assert.equal(yield* count("listens"), 1);
    }),
  ),
);

it.live("a stopped runtime reads no listeners", () =>
  listenersScenario({ running: false }, ({ service, count, forwardedPorts }) =>
    Effect.gen(function* () {
      yield* service.refresh;
      assert.deepEqual(yield* service.forwardedPorts, []);
      assert.equal(yield* count("listens"), 0);
      assert.deepEqual(forwardedPorts, []);
    }),
  ),
);

const dropInput = (paths: ReadonlyArray<string>, threadId = messageThreadId) => ({
  projectId,
  threadId,
  paths,
});

const writeFiles = (files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const [file, text] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, text);
    }
  });

it.live(
  "resolveDropPaths returns paths unchanged for a host thread or when agents run on the host",
  () =>
    Effect.gen(function* () {
      const unchangedIn = (
        options: Pick<Parameters<typeof scenario>[0], "resolution">,
        threadId: ThreadId,
      ) =>
        scenario({ running: true, ...options }, ({ dir, service, count }) =>
          Effect.gen(function* () {
            const outside = `${dir}/outside/a.txt`;
            yield* writeFiles({ [outside]: "a" });
            yield* service.check(projectId);
            const before = yield* count("checks");
            const results = yield* service.resolveDropPaths(dropInput([outside], threadId));
            assert.deepEqual(results, [{ _tag: "Mapped", hostPath: outside, path: outside }]);
            assert.equal(yield* count("checks"), before);
          }),
        );
      yield* unchangedIn({}, hostThreadId);
      yield* unchangedIn(
        {
          resolution: (runtime) => ({
            kind: "runtime",
            source: "chosen",
            runtimeId,
            runtime: { ...runtime, routes: { agents: false } },
          }),
        },
        messageThreadId,
      );
    }),
);

it.live("resolveDropPaths maps the project root and attachments without an exec", () =>
  scenario(
    { running: true, pathMap: (dir) => [{ hostPath: `${dir}/app`, runtimePath: "/workspace" }] },
    ({ dir, service, count }) =>
      Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const attachment = `${serverConfig.attachmentsDir}/a.png`;
        yield* service.check(projectId);
        const before = yield* count("checks");
        const results = yield* service.resolveDropPaths(
          dropInput([`${dir}/app/src/a.ts`, attachment]),
        );
        assert.deepEqual(results, [
          { _tag: "Mapped", hostPath: `${dir}/app/src/a.ts`, path: "/workspace/src/a.ts" },
          { _tag: "Mapped", hostPath: attachment, path: attachment },
        ]);
        assert.equal(yield* count("checks"), before);
      }),
  ),
);

it.live("resolveDropPaths probes every outside path with one exec", () =>
  scenario({ running: true }, ({ dir, service, count }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = [`${dir}/outside/a.txt`, `${dir}/outside/b.txt`, `${dir}/outside/folder`];
      yield* writeFiles({ [paths[0]!]: "a", [paths[1]!]: "bb" });
      yield* fs.makeDirectory(paths[2]!, { recursive: true });
      yield* service.check(projectId);
      const before = yield* count("checks");
      const results = yield* service.resolveDropPaths(dropInput(paths));
      assert.deepEqual(
        results,
        paths.map((hostPath) => ({ _tag: "Mapped", hostPath, path: hostPath })),
      );
      assert.equal((yield* count("checks")) - before, 1);
    }),
  ),
);

it.live("resolveDropPaths copies a file the runtime sees at a different size", () =>
  scenario(
    {
      running: true,
      pathMap: (dir) => [{ hostPath: `${dir}/outside`, runtimePath: `${dir}/view` }],
    },
    ({ dir, service }) =>
      Effect.gen(function* () {
        const host = `${dir}/outside/f.txt`;
        yield* writeFiles({ [host]: "aaaa", [`${dir}/view/f.txt`]: "bb" });
        yield* service.check(projectId);
        const [first] = yield* service.resolveDropPaths(dropInput([host]));
        assert.equal(first?._tag, "Copied");
        yield* writeFiles({ [`${dir}/view/f.txt`]: "aaaa" });
        const [second] = yield* service.resolveDropPaths(dropInput([host]));
        assert.deepEqual(second, { _tag: "Mapped", hostPath: host, path: `${dir}/view/f.txt` });
      }),
  ),
);

it.live("resolveDropPaths copies unseen files and folders into the thread's staging folder", () =>
  scenario(
    {
      running: true,
      pathMap: (dir) => [{ hostPath: `${dir}/outside`, runtimePath: "/t3-drop-missing/outside" }],
    },
    ({ dir, service }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const report = `${dir}/outside/report.txt`;
        yield* writeFiles({
          [report]: "report bytes",
          [`${dir}/outside/docs/deep/n.txt`]: "nested",
        });
        yield* fs.makeDirectory(`${dir}/outside/sub`, { recursive: true });
        const readOnly = `${dir}/outside/docs/deep`;
        yield* fs.chmod(readOnly, 0o555);
        yield* Effect.addFinalizer(() => fs.chmod(readOnly, 0o755).pipe(Effect.ignore));
        yield* service.check(projectId);
        const stagingPrefix = `${serverConfig.attachmentsDir}/dropped/thread-a/`;
        const copiedPath = (
          result: { readonly _tag: string; readonly path?: string } | undefined,
        ) => {
          assert.equal(result?._tag, "Copied");
          assert.isTrue(result?.path?.startsWith(stagingPrefix));
          return result?.path ?? "";
        };

        const [one] = yield* service.resolveDropPaths(dropInput([report]));
        const [two] = yield* service.resolveDropPaths(dropInput([report]));
        const [folder] = yield* service.resolveDropPaths(dropInput([`${dir}/outside/docs`]));
        const [dotted] = yield* service.resolveDropPaths(dropInput([`${dir}/outside/sub/..`]));

        const first = copiedPath(one);
        const second = copiedPath(two);
        assert.match(first.slice(stagingPrefix.length), /^[^/]+\/report\.txt$/);
        assert.notEqual(first, second);
        assert.equal(yield* fs.readFileString(first), "report bytes");
        assert.equal(yield* fs.readFileString(second), "report bytes");
        assert.equal(yield* fs.readFileString(`${copiedPath(folder)}/deep/n.txt`), "nested");
        assert.match(copiedPath(dotted).slice(stagingPrefix.length), /^[^/]+\/outside$/);
        assert.equal((yield* fs.stat(`${copiedPath(folder)}/deep`)).mode & 0o777, 0o555);
        yield* removeDroppedCopies(fs, {
          attachmentsDir: serverConfig.attachmentsDir,
          threadId: "thread-a",
        });
        assert.isFalse(yield* fs.exists(stagingPrefix));
      }),
  ),
);

it.live("resolveDropPaths starts a stopped runtime, then probes", () =>
  scenario({}, ({ dir, service, count }) =>
    Effect.gen(function* () {
      const file = `${dir}/outside/a.txt`;
      yield* writeFiles({ [file]: "a" });
      const [result] = yield* service.resolveDropPaths(dropInput([file]));
      assert.deepEqual(result, { _tag: "Mapped", hostPath: file, path: file });
      assert.equal(yield* count("starts"), 1);
    }),
  ),
);

it.live("resolveDropPaths copies when the runtime fails to start", () =>
  scenario(
    { commands: (dir) => ({ start: `echo x >> ${dir}/starts; exit 1` }) },
    ({ dir, service, count }) =>
      Effect.gen(function* () {
        const file = `${dir}/outside/a.txt`;
        yield* writeFiles({ [file]: "a" });
        const [result] = yield* service.resolveDropPaths(dropInput([file]));
        assert.equal(result?._tag, "Copied");
        assert.equal(yield* count("starts"), 1);
        assert.equal(yield* count("checks"), 0);
      }),
  ),
);

it.live("resolveDropPaths leaves a stopped runtime alone when every path is shared", () =>
  scenario({}, ({ dir, service, count }) =>
    Effect.gen(function* () {
      const inProject = `${dir}/app/a.txt`;
      const [result] = yield* service.resolveDropPaths(dropInput([inProject]));
      assert.deepEqual(result, { _tag: "Mapped", hostPath: inProject, path: inProject });
      assert.equal(yield* count("starts"), 0);
    }),
  ),
);

it.live("resolveDropPaths copies when the probe fails and leaves the state running", () =>
  scenario(
    {
      running: true,
      exec: { args: sh(`case "$*" in *t3-drop-probe*) exit 3;; esac; exec "$@"`) },
    },
    ({ dir, service }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const file = `${dir}/outside/a.txt`;
        yield* writeFiles({ [file]: "a" });
        yield* service.check(projectId);
        const [result] = yield* service.resolveDropPaths(dropInput([file]));
        assert.equal(result?._tag, "Copied");
        assert.equal(yield* service.runState(runtimeId, path.join(dir, "app")), "running");
      }),
  ),
);

it.live("resolveDropPaths refuses an item over 1 GB without writing", () =>
  scenario(
    {
      running: true,
      pathMap: (dir) => [{ hostPath: `${dir}/outside`, runtimePath: "/t3-drop-missing/outside" }],
    },
    ({ dir, service }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const big = `${dir}/outside/big.bin`;
        const folderBig = `${dir}/outside/folder/big.bin`;
        yield* fs.makeDirectory(`${dir}/outside/folder`, { recursive: true });
        for (const file of [big, folderBig]) {
          yield* fs.writeFileString(file, "");
          yield* fs.truncate(file, RUNTIME_DROP_COPY_MAX_BYTES + 1);
        }
        yield* service.check(projectId);
        const results = yield* service.resolveDropPaths(dropInput([big, `${dir}/outside/folder`]));
        assert.deepEqual(
          results.map((result) => result._tag),
          ["TooLarge", "TooLarge"],
        );
        assert.isFalse(yield* fs.exists(`${serverConfig.attachmentsDir}/dropped`));
      }),
  ),
);

it.live("resolveDropPaths reports a missing host path as failed", () =>
  scenario({ running: true }, ({ dir, service }) =>
    Effect.gen(function* () {
      const [result] = yield* service.resolveDropPaths(dropInput([`${dir}/outside/gone.txt`]));
      assert.equal(result?._tag, "Failed");
      assert.include(result?._tag === "Failed" ? result.message : "", "gone.txt");
    }),
  ),
);

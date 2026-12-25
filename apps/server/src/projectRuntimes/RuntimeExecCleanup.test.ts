// oxlint-disable effecttsgo/node-builtin-import -- the reap test needs a real orphan process and a pid that no longer exists
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectRuntimeConfig, ProjectRuntimeId } from "@t3tools/contracts/projectRuntimes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as ProjectionStoreTestkit from "../orchestration-v2/ProjectionStore.testkit.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import { layer as processRunnerLayer } from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as ProjectRuntimeResolver from "./ProjectRuntimeResolver.ts";
import * as RuntimeExecCleanup from "./RuntimeExecCleanup.ts";
import * as RuntimeServiceTestkit from "./RuntimeService.testkit.ts";

const projectId = ProjectId.make("project-a");
const runtimeId = "dev" as ProjectRuntimeId;
const projectRoot = "/work/app";
const runtime: ProjectRuntimeConfig = {
  displayName: "Local sh",
  status: { args: ["true"], runningPattern: "running" },
  start: { args: ["true"] },
  exec: { args: ["env"] },
};

const execIdA = "6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f";
const execIdB = "11111111-2222-4333-8444-555555555555";

const deadPid = () => NodeChildProcess.spawnSync("true").pid;

const collaborators = (state: "running" | "stopped" | "failing") => {
  const checks: Array<string> = [];
  const layer = Layer.mergeAll(
    RuntimeServiceTestkit.layerTestWith({
      check: (id) =>
        Effect.sync(() => void checks.push(id)).pipe(
          Effect.andThen(
            state === "failing"
              ? Effect.die("runtime unreachable")
              : Effect.succeed(
                  RuntimeServiceTestkit.runtimeState({ projectId: id, runtimeId, state }),
                ),
          ),
        ),
    }),
    ProjectRuntimeResolver.layer.pipe(
      Layer.provide(
        ServerSettingsService.layerTest({ runIn: runtimeId, runtimes: { [runtimeId]: runtime } }),
      ),
      Layer.provide(T3ProjectFileLoader.layer),
    ),
    Layer.effectDiscard(
      ProjectionStoreTestkit.createProject({ projectId, workspaceRoot: projectRoot }).pipe(
        Effect.orDie,
      ),
    ).pipe(Layer.provideMerge(ProjectionStoreTestkit.layerMemory)),
    processRunnerLayer,
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  return { checks, layer };
};

const writeRecord = (
  directory: string,
  record: { readonly execId: string; readonly ownerPid: number; readonly ownerRun: string },
) => {
  const path = NodePath.join(directory, `${record.execId}.json`);
  NodeFS.writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      hostname: NodeOS.hostname(),
      projectId,
      runtimeId,
      projectRoot,
      mode: "session",
      ...record,
    }),
  );
  return path;
};

const tempDirectory = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-runtime-execs-"))),
  (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
);

// The id in the environment is how the reap finds it; it is not tied to the parent process.
const orphan = (execId: string) => {
  const child = NodeChildProcess.spawn("sleep", ["300"], {
    env: { ...process.env, T3_RUNTIME_EXEC: execId },
    stdio: "ignore",
    detached: true,
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return {
    child,
    exited,
    alive: () => child.exitCode === null && child.signalCode === null,
    release: Effect.sync(() => void child.kill("SIGKILL")),
  };
};

it.live("reaps a real orphan of a dead owner in a running runtime and deletes the record", () =>
  Effect.gen(function* () {
    const directory = yield* tempDirectory;
    const { checks, layer } = collaborators("running");
    const leftover = orphan(execIdA);
    yield* Effect.addFinalizer(() => leftover.release);
    const path = writeRecord(directory, { execId: execIdA, ownerPid: deadPid()!, ownerRun: "old" });

    yield* RuntimeExecCleanup.reapLeftoverExecs({ directory, ownerRun: "now" }).pipe(
      Effect.provide(layer),
    );
    yield* Effect.promise(() => leftover.exited).pipe(Effect.timeout("10 seconds"));

    assert.deepEqual(checks, [projectId]);
    assert.isFalse(leftover.alive());
    assert.isFalse(NodeFS.existsSync(path));
  }).pipe(Effect.scoped),
);

it.live("leaves a record whose owner is alive alone", () =>
  Effect.gen(function* () {
    const directory = yield* tempDirectory;
    const { checks, layer } = collaborators("running");
    const leftover = orphan(execIdA);
    yield* Effect.addFinalizer(() => leftover.release);
    const path = writeRecord(directory, {
      execId: execIdA,
      ownerPid: process.pid,
      ownerRun: "now",
    });

    yield* RuntimeExecCleanup.reapLeftoverExecs({ directory, ownerRun: "now" }).pipe(
      Effect.provide(layer),
    );

    assert.deepEqual(checks, []);
    assert.isTrue(leftover.alive());
    assert.isTrue(NodeFS.existsSync(path));
  }).pipe(Effect.scoped),
);

it.live("deletes the record of a stopped runtime without running anything inside", () =>
  Effect.gen(function* () {
    const directory = yield* tempDirectory;
    const { layer } = collaborators("stopped");
    const leftover = orphan(execIdA);
    yield* Effect.addFinalizer(() => leftover.release);
    const path = writeRecord(directory, { execId: execIdA, ownerPid: deadPid()!, ownerRun: "old" });

    yield* RuntimeExecCleanup.reapLeftoverExecs({ directory, ownerRun: "now" }).pipe(
      Effect.provide(layer),
    );

    assert.isFalse(NodeFS.existsSync(path));
    assert.isTrue(leftover.alive());
  }).pipe(Effect.scoped),
);

it.live("keeps the record for the next startup when the runtime can't be checked", () =>
  Effect.gen(function* () {
    const directory = yield* tempDirectory;
    const { layer } = collaborators("failing");
    const path = writeRecord(directory, { execId: execIdA, ownerPid: deadPid()!, ownerRun: "old" });

    yield* RuntimeExecCleanup.reapLeftoverExecs({ directory, ownerRun: "now" }).pipe(
      Effect.provide(layer),
    );

    assert.isTrue(NodeFS.existsSync(path));
  }).pipe(Effect.scoped),
);

const buildService = Effect.gen(function* () {
  const baseDir = yield* tempDirectory;
  const { layer: collaborating } = collaborators("stopped");
  const layer = RuntimeExecCleanup.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
    Layer.provideMerge(collaborating),
  );
  const scope = yield* Scope.make();
  const context = yield* Layer.buildWithScope(layer, scope);
  const config = Context.get(context, ServerConfig.ServerConfig);
  return {
    scope,
    service: Context.get(context, RuntimeExecCleanup.RuntimeExecCleanup),
    recordPath: (execId: string) =>
      NodePath.join(config.stateDir, "runtime-execs", `${execId}.json`),
  };
}).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const launch = (execId: string) => ({
  projectId,
  runtimeId,
  projectRoot,
  execId,
  mode: "session" as const,
});

it.effect("writes a record on remember and removes it, once, on forget", () =>
  Effect.gen(function* () {
    const { scope, service, recordPath } = yield* buildService;
    const forget = service.remember(launch(execIdA));
    assert.isTrue(NodeFS.existsSync(recordPath(execIdA)));
    const record = JSON.parse(NodeFS.readFileSync(recordPath(execIdA), "utf8"));
    assert.equal(record.execId, execIdA);
    assert.equal(record.ownerPid, process.pid);
    forget();
    forget();
    assert.isFalse(NodeFS.existsSync(recordPath(execIdA)));
    yield* Scope.close(scope, Exit.void);
  }).pipe(Effect.scoped),
);

it.effect("shutdown waits for a remembered launch to be forgotten", () =>
  Effect.gen(function* () {
    const { scope, service, recordPath } = yield* buildService;
    const forget = service.remember(launch(execIdA));
    const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
    yield* TestClock.adjust("1 second");
    assert.isUndefined(closing.pollUnsafe());
    forget();
    yield* TestClock.adjust("100 millis");
    yield* Fiber.join(closing);
    assert.isFalse(NodeFS.existsSync(recordPath(execIdA)));
  }).pipe(Effect.scoped),
);

it.effect("shutdown gives up after the bound and keeps the record of what is left", () =>
  Effect.gen(function* () {
    const { scope, service, recordPath } = yield* buildService;
    service.remember(launch(execIdB));
    const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
    yield* TestClock.adjust("9 seconds");
    assert.isUndefined(closing.pollUnsafe());
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(closing);
    assert.isTrue(NodeFS.existsSync(recordPath(execIdB)));
  }).pipe(Effect.scoped),
);

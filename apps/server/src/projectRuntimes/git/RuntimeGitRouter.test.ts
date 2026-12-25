// oxlint-disable effecttsgo/node-builtin-import -- the fixture repositories are built with the real git binary before any Effect runs
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, afterAll, beforeAll, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProjectRuntimeId, type ProjectRuntimeConfig } from "@t3tools/contracts/projectRuntimes";
import {
  RuntimeMissingError,
  RuntimeStartNotApprovedError,
} from "@t3tools/contracts/projectRuntimeState";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { ProcessRunner } from "../../processRunner.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  ProjectRuntimeResolver,
  runtimeMissingError,
  type ProjectRuntimeResolution,
} from "../ProjectRuntimeResolver.ts";
import { runtimeKey } from "../runtimeExec.ts";
import { RuntimeService } from "../RuntimeService.ts";
import {
  BackgroundGit,
  GitOnHost,
  GitRoutedLike,
  GitRuntimeRouterSlot,
  RuntimeGitUnavailableError,
  ScratchGit,
  make,
  runsGitInRuntime,
  runtimeForWorktreeLayout,
  runtimeGitSkipsBackground,
  runtimeGitStartRefusal,
  runtimeGitTempDirectory,
  runtimeGitVersionKey,
  type GitRoutePlan,
} from "./RuntimeGitRouter.ts";

const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const runtimeId = ProjectRuntimeId.make("dev");

const runtimeWith = (routes: ProjectRuntimeConfig["routes"] = {}): ProjectRuntimeConfig => ({
  displayName: "Devcontainer (dev)",
  status: { args: ["true"], runningPattern: "running" },
  start: { args: ["true"] },
  exec: { args: ["dev", "exec", "-i", "--"], failureExitCode: 125 },
  routes,
});

const settingsWith = (runtimes: ServerSettings["runtimes"]) => ({ runtimes }) as ServerSettings;

const fixture = {
  base: "",
  main: "",
  linked: "",
  linkedApp: "",
  app: "",
  other: "",
};

const git = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@test.com", ...args],
    { cwd, stdio: "ignore" },
  );

beforeAll(() => {
  fixture.base = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-git-router-")),
  );
  fixture.main = NodePath.join(fixture.base, "main");
  fixture.app = NodePath.join(fixture.main, "packages", "app");
  fixture.linked = NodePath.join(fixture.base, "linked");
  fixture.linkedApp = NodePath.join(fixture.linked, "packages", "app");
  fixture.other = NodePath.join(fixture.base, "other");
  NodeFS.mkdirSync(fixture.app, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(fixture.app, "index.txt"), "app\n");
  git(fixture.main, "init", "-q");
  git(fixture.main, "add", ".");
  git(fixture.main, "commit", "-q", "-m", "initial");
  git(fixture.main, "worktree", "add", "-q", fixture.linked, "-b", "linked-branch");
  NodeFS.mkdirSync(fixture.other);
  git(fixture.other, "init", "-q");
});

afterAll(() => {
  NodeFS.rmSync(fixture.base, { recursive: true, force: true });
});

const dyingSpawner = ChildProcessSpawner.make(() =>
  Effect.die("Resolving a project must not spawn a process"),
);

interface HarnessOptions {
  readonly runtime?: ProjectRuntimeConfig;
  readonly state?: "running" | "stopped";
  readonly settings?: ServerSettings;
  readonly rows?: ReadonlyArray<{ readonly projectId: ProjectId; readonly workspaceRoot: string }>;
  readonly dyingStore?: boolean;
  readonly gateEnsureReady?: boolean;
  readonly ensureReady?: RuntimeService["Service"]["ensureReady"];
  readonly startBlocker?: "start-not-approved" | "stopped";
}

const makeHarness = Effect.fn("makeHarness")(function* (options: HarnessOptions = {}) {
  const runtime = options.runtime ?? runtimeWith();
  const state = { current: options.state ?? "running" };
  const resolution: { current: ProjectRuntimeResolution } = {
    current: { kind: "runtime", source: "chosen", runtimeId, runtime },
  };
  const rows = options.rows ?? [
    { projectId: projectA, workspaceRoot: fixture.main },
    { projectId: projectB, workspaceRoot: fixture.app },
  ];
  const storeLists: Array<ReadonlyArray<string> | undefined> = [];
  const ensureInputs: Array<unknown> = [];
  const worktreeChanges: Array<ProjectId> = [];
  const ensureCalled = yield* Queue.unbounded<void>();
  const gate = yield* Deferred.make<void>();
  if (!options.gateEnsureReady) yield* Deferred.succeed(gate, undefined);

  const changes = yield* Queue.unbounded<ServerSettings>();
  const pulls = yield* Queue.unbounded<void>();
  const settings = options.settings ?? settingsWith({ [runtimeId]: runtime });
  const settingsService = {
    getSettings: Effect.succeed(settings),
    // A pull after an element means the router has finished handling it.
    subscribeChanges: Effect.succeed(
      Stream.fromEffectRepeat(
        Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
      ),
    ),
  };
  const store = {
    list: (input?: { readonly workspaceRoots?: ReadonlyArray<string> }) =>
      options.dyingStore
        ? Effect.die("The project store must not be read")
        : Effect.sync(() => {
            storeLists.push(input?.workspaceRoots);
            const roots = input?.workspaceRoots;
            return roots === undefined
              ? rows
              : rows.filter((row) => roots.includes(row.workspaceRoot));
          }),
  };
  const runtimeService = {
    runState: () => Effect.succeed(state.current),
    ensureReady:
      options.ensureReady ??
      ((input: unknown) =>
        Effect.sync(() => ensureInputs.push(input)).pipe(
          Effect.andThen(Queue.offer(ensureCalled, undefined)),
          Effect.andThen(Deferred.await(gate)),
        )),
    reportExecExit: () => Effect.void,
    startBlocker: () => Effect.succeed(options.startBlocker),
    reportMissing: ({ projectId, resolution }: { projectId: ProjectId; resolution: never }) =>
      Effect.fail(runtimeMissingError(projectId, resolution)),
    reportWorktreeChange: (id: ProjectId) => Effect.sync(() => worktreeChanges.push(id)),
  };
  const resolver = { resolve: () => Effect.sync(() => resolution.current) };

  const router = yield* make.pipe(
    Effect.provideService(ServerSettingsService, settingsService as never),
    Effect.provideService(ProjectStoreV2, store as never),
    Effect.provideService(RuntimeService, runtimeService as never),
    Effect.provideService(ProjectRuntimeResolver, resolver as never),
    Effect.provideService(ProcessRunner, {
      run: () => Effect.die("Resolving a project must not run a process"),
    } as never),
  );

  let pushes = 0;
  let pullsTaken = 0;
  const pushSettings = Effect.fn("pushSettings")(function* (next: ServerSettings) {
    pushes += 1;
    yield* Queue.offer(changes, next);
    while (pullsTaken < pushes + 1) {
      yield* Queue.take(pulls);
      pullsTaken += 1;
    }
  });

  return {
    router,
    state,
    resolution,
    storeLists,
    ensureInputs,
    worktreeChanges,
    ensureCalled,
    releaseEnsureReady: Deferred.succeed(gate, undefined),
    pushSettings,
    runtime,
  };
});

const test = <A, E>(
  name: string,
  body: () => Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem | Path.Path>,
) =>
  it.effect(name, () =>
    body().pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, dyingSpawner),
    ),
  );

const directoriesAbove = (start: string, includeStart = false) => {
  const found: Array<string> = includeStart ? [start] : [];
  for (let current = start; NodePath.dirname(current) !== current;) {
    current = NodePath.dirname(current);
    found.push(current);
  }
  return found;
};

const planFor = (
  harness: Effect.Success<ReturnType<typeof makeHarness>>,
  args: ReadonlyArray<string>,
  cwd = fixture.main,
) => harness.router.plan({ args, cwd });

const tagOf = (plan: GitRoutePlan) => (plan._tag === "host" ? `host:${plan.fallback}` : "routed");

describe("RuntimeGitRouter fast path", () => {
  test("never reads the project store for read-only git when no runtimes are configured", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ settings: settingsWith(undefined), dyingStore: true });
      assert.equal(tagOf(yield* planFor(harness, ["status"])), "host:none");
      assert.isUndefined(yield* harness.router.tempDirectory(fixture.main));
    }));

  test("never reads the project store when the runtimes map is empty", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ settings: settingsWith({}), dyingStore: true });
      assert.equal(tagOf(yield* planFor(harness, ["status"])), "host:none");
    }));

  test("mutating git on a host project with no runtimes stays on the host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ settings: settingsWith({}) });
      harness.resolution.current = { kind: "host", source: "auto" };
      assert.equal(tagOf(yield* planFor(harness, ["commit", "-m", "x"])), "host:none");
    }));

  test("mutating git fails for a t3.json runtime this server does not have, and status still runs", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ settings: settingsWith({}) });
      harness.resolution.current = {
        kind: "missing",
        runtimeId: "dev",
        from: "t3.json",
        reason: "not-configured",
      };
      const error = yield* Effect.flip(planFor(harness, ["commit", "-m", "x"]));
      assert.instanceOf(error, RuntimeMissingError);
      assert.include(error.message, "t3.json");
      assert.equal(tagOf(yield* planFor(harness, ["status"])), "host:none");
    }));

  test("active is true for mutating git only while no runtimes are configured", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ settings: settingsWith({}) });
      assert.isFalse(harness.router.active(["status"], fixture.main));
      assert.isTrue(harness.router.active(["commit", "-m", "x"], fixture.main));
    }));
});

describe("RuntimeGitRouter resolution", () => {
  test("resolves the main checkout, a linked worktree and a subfolder project", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const rootOf = (cwd: string) =>
        harness.router.routedProject(cwd).pipe(Effect.map((project) => project?.projectRoot));
      assert.equal(yield* rootOf(fixture.main), fixture.main);
      assert.equal(yield* rootOf(fixture.linked), fixture.main);
      assert.equal(yield* rootOf(fixture.linkedApp), fixture.app);
      assert.equal(yield* rootOf(fixture.app), fixture.app);
    }));

  test("finds the git common dir of a linked worktree through its .git file", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const project = yield* harness.router.routedProject(fixture.linked);
      assert.equal(project?.gitCommonDir, NodePath.join(fixture.main, ".git"));
    }));

  test("a missing runtime fails mutating git without starting anything, and reads run on the host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      harness.resolution.current = {
        kind: "missing",
        runtimeId: "gone",
        from: "settings",
        reason: "not-configured",
      };
      assert.equal(tagOf(yield* planFor(harness, ["status"])), "host:host");
      const error = yield* Effect.flip(planFor(harness, ["commit", "-m", "x"]));
      assert.instanceOf(error, RuntimeMissingError);
      assert.deepEqual(harness.ensureInputs, []);
    }));

  test("resolves an unrelated repository to the host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      assert.isUndefined(yield* harness.router.routedProject(fixture.other));
      assert.equal(tagOf(yield* planFor(harness, ["status"], fixture.other)), "host:none");
    }));

  test("resolves a host project to the host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      harness.resolution.current = { kind: "host", source: "chosen" };
      assert.isUndefined(yield* harness.router.routedProject(fixture.main));
      assert.equal(tagOf(yield* planFor(harness, ["commit"])), "host:none");
    }));

  test("applies -C when it picks the directory to resolve", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const plan = yield* harness.router.plan({
        args: ["-C", fixture.other, "status"],
        cwd: fixture.main,
      });
      assert.equal(tagOf(plan), "host:none");
    }));

  test("asks the store once for every candidate root", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.router.routedProject(fixture.linkedApp);
      assert.equal(harness.storeLists.length, 1);
      assert.deepStrictEqual(harness.storeLists[0], [
        fixture.linkedApp,
        NodePath.join(fixture.linked, "packages"),
        fixture.linked,
        fixture.app,
        NodePath.join(fixture.main, "packages"),
        fixture.main,
        ...directoriesAbove(fixture.base, true),
      ]);
    }));

  test("serves a repeated lookup from its cache", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.router.routedProject(fixture.main);
      yield* harness.router.routedProject(fixture.main);
      assert.equal(harness.storeLists.length, 1);
    }));

  test("looks a positive location up again after 10 minutes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.router.routedProject(fixture.main);
      yield* TestClock.adjust("599 seconds");
      yield* harness.router.routedProject(fixture.main);
      assert.equal(harness.storeLists.length, 1);
      yield* TestClock.adjust("2 seconds");
      yield* harness.router.routedProject(fixture.main);
      assert.equal(harness.storeLists.length, 2);
    }));

  test("looks a null location up again after 60 seconds", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.router.routedProject(fixture.other);
      const before = harness.storeLists.length;
      yield* TestClock.adjust("59 seconds");
      yield* harness.router.routedProject(fixture.other);
      assert.equal(harness.storeLists.length, before);
      yield* TestClock.adjust("2 seconds");
      yield* harness.router.routedProject(fixture.other);
      // An indexed lookup, then the listing for the realpath fallback.
      assert.equal(harness.storeLists.length, before + 2);
    }));

  test("tells the runtime service before a worktree add, not before a status", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* planFor(harness, ["status"]);
      assert.deepStrictEqual(harness.worktreeChanges, []);
      yield* planFor(harness, ["worktree", "add", "../x"]);
      assert.deepStrictEqual(harness.worktreeChanges, [projectA]);
    }));

  test("stops serving a stale Run in after the settings change", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      assert.equal(tagOf(yield* planFor(harness, ["commit"])), "routed");
      harness.resolution.current = { kind: "host", source: "chosen" };
      assert.equal(tagOf(yield* planFor(harness, ["commit"])), "routed");
      yield* harness.pushSettings(settingsWith({ [runtimeId]: harness.runtime }));
      assert.equal(tagOf(yield* planFor(harness, ["commit"])), "host:none");
    }));
});

describe("RuntimeGitRouter routes", () => {
  const calls = {
    commit: ["commit", "-m", "x"],
    updateRef: ["update-ref", "refs/heads/x", "abc"],
    status: ["status"],
  };

  test("routes nothing under none", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ runtime: runtimeWith({ git: "none" }) });
      for (const args of Object.values(calls)) {
        assert.equal(tagOf(yield* planFor(harness, args)), "host:none");
      }
      assert.equal(harness.ensureInputs.length, 0);
    }));

  test("routes only the calls that run hooks under hooks", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ runtime: runtimeWith({ git: "hooks" }) });
      assert.equal(tagOf(yield* planFor(harness, calls.commit)), "routed");
      assert.equal(tagOf(yield* planFor(harness, calls.updateRef)), "host:none");
      assert.equal(tagOf(yield* planFor(harness, calls.status)), "host:none");
      assert.equal(harness.ensureInputs.length, 1);
    }));

  test("routes every call under all", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ runtime: runtimeWith({ git: "all" }) });
      for (const args of Object.values(calls)) {
        assert.equal(tagOf(yield* planFor(harness, args)), "routed");
      }
    }));
});

describe("RuntimeGitRouter stopped runtime", () => {
  test("lets a read-only call follow gitWhenStopped host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        runtime: runtimeWith({ gitWhenStopped: "host" }),
        state: "stopped",
      });
      assert.equal(tagOf(yield* planFor(harness, ["status"])), "host:host");
      assert.equal(harness.ensureInputs.length, 0);
    }));

  test("lets a read-only call follow gitWhenStopped start", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        runtime: runtimeWith({ gitWhenStopped: "start" }),
        state: "stopped",
      });
      assert.equal(tagOf(yield* planFor(harness, ["status"])), "routed");
      assert.equal(harness.ensureInputs.length, 1);
    }));

  test("fails mutating git until a person starts the runtime, then starts it", () =>
    Effect.gen(function* () {
      const approved = { current: false };
      let starts = 0;
      const harness = yield* makeHarness({
        state: "stopped",
        ensureReady: ({ projectId }) =>
          approved.current
            ? Effect.sync(() => {
                starts += 1;
                return null;
              })
            : Effect.fail(
                new RuntimeStartNotApprovedError({
                  projectId,
                  runtimeId,
                  displayName: "Devcontainer (dev)",
                }),
              ),
      });
      const error = yield* planFor(harness, ["commit", "-m", "x"]).pipe(Effect.flip);
      assert.instanceOf(error, RuntimeGitUnavailableError);
      assert.equal(
        error.message,
        "Git can't run in Devcontainer (dev) because it is stopped. Start it or send a message in one of the project's threads, then try again.",
      );
      approved.current = true;
      assert.equal(tagOf(yield* planFor(harness, ["commit", "-m", "x"])), "routed");
      assert.equal(starts, 1);
    }));

  test("lets a read-only call follow gitWhenStopped fail", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        runtime: runtimeWith({ gitWhenStopped: "fail" }),
        state: "stopped",
      });
      const error = yield* planFor(harness, ["status"]).pipe(Effect.flip);
      assert.instanceOf(error, RuntimeGitUnavailableError);
      assert.equal(error.reason, "stopped");
      assert.include(error.message, "Devcontainer (dev)");
      assert.equal(harness.ensureInputs.length, 0);
    }));

  it.effect.each(["start", "host", "fail"] as const)(
    "makes the runtime ready for update-ref and fetch under gitWhenStopped %s",
    (gitWhenStopped) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          runtime: runtimeWith({ gitWhenStopped }),
          state: "stopped",
        });
        const plan = yield* planFor(harness, ["update-ref", "refs/heads/x", "abc"]);
        assert.equal(plan._tag, "routed");
        assert.equal(harness.ensureInputs.length, 1);
        yield* planFor(harness, ["fetch", "origin"]);
        assert.equal(harness.ensureInputs.length, 2);
      }).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, dyingSpawner),
      ),
  );

  it.effect.each(["start", "host", "fail"] as const)(
    "never starts the runtime for background git under gitWhenStopped %s",
    (gitWhenStopped) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          runtime: runtimeWith({ gitWhenStopped }),
          state: "stopped",
        });
        yield* Effect.gen(function* () {
          for (const args of [
            ["fetch", "origin"],
            ["update-ref", "refs/heads/x", "abc"],
          ]) {
            const error = yield* planFor(harness, args).pipe(Effect.flip);
            assert.instanceOf(error, RuntimeGitUnavailableError);
            assert.equal(error.reason, "stopped");
          }
          if (gitWhenStopped === "start") {
            assert.equal(tagOf(yield* planFor(harness, ["status"])), "host:host");
          }
        }).pipe(Effect.provideService(BackgroundGit, true));
        assert.equal(harness.ensureInputs.length, 0);
      }).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, dyingSpawner),
      ),
  );

  test("a background mutating call runs routed when the runtime is running", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ state: "running" });
      const plan = yield* planFor(harness, ["fetch", "origin"]).pipe(
        Effect.provideService(BackgroundGit, true),
      );
      assert.equal(tagOf(plan), "routed");
      assert.equal(plan._tag === "routed" && plan.background, true);
      assert.equal(harness.ensureInputs.length, 0);
    }));

  test("a ScratchGit read-tree follows gitWhenStopped host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        runtime: runtimeWith({ gitWhenStopped: "host" }),
        state: "stopped",
      });
      const plan = yield* planFor(harness, ["read-tree", "--empty"]).pipe(
        Effect.provideService(ScratchGit, true),
      );
      assert.equal(tagOf(plan), "host:host");
      assert.equal(harness.ensureInputs.length, 0);
    }));

  test("runtimeFailed answers host for a background read under start, so nothing restarts", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        runtime: runtimeWith({ gitWhenStopped: "start" }),
        state: "running",
      });
      const background = yield* planFor(harness, ["status"]).pipe(
        Effect.provideService(BackgroundGit, true),
      );
      const foreground = yield* planFor(harness, ["status"]);
      assert.equal(background._tag, "routed");
      assert.equal(foreground._tag, "routed");
      if (background._tag !== "routed" || foreground._tag !== "routed") return;
      const exit = { code: 125, stderr: "" };
      assert.equal((yield* harness.router.runtimeFailed(background, exit)).fallback, "host");
      assert.equal((yield* harness.router.runtimeFailed(foreground, exit)).fallback, "start");
      const mutating = yield* planFor(harness, ["fetch", "origin"]).pipe(
        Effect.provideService(BackgroundGit, true),
      );
      if (mutating._tag !== "routed") return assert.fail("expected a routed plan");
      assert.equal((yield* harness.router.runtimeFailed(mutating, exit)).fallback, "fail");
    }));

  describe("stopped by a person", () => {
    const stoppedByPerson: RuntimeService["Service"]["ensureReady"] = ({ projectId }) =>
      Effect.fail(
        new RuntimeStartNotApprovedError({
          projectId,
          runtimeId,
          displayName: "Devcontainer (dev)",
          reason: "stopped-by-person",
        }),
      );

    test("a read under start goes to the host", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          runtime: runtimeWith({ gitWhenStopped: "start" }),
          state: "stopped",
          ensureReady: stoppedByPerson,
        });
        assert.equal(tagOf(yield* planFor(harness, ["status"])), "host:host");
      }));

    test("a mutating call fails with the stopped reason", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ state: "stopped", ensureReady: stoppedByPerson });
        const error = yield* planFor(harness, ["commit", "-m", "x"]).pipe(Effect.flip);
        assert.instanceOf(error, RuntimeGitUnavailableError);
        assert.equal(error.reason, "stopped");
      }));
  });
});

describe("RuntimeGitRouter silent start", () => {
  const captureLogs = () => {
    const entries: Array<{
      readonly level: string;
      readonly message: unknown;
      readonly annotations: Record<string, unknown>;
    }> = [];
    const layer = Logger.layer(
      [
        Logger.make((options) => {
          const { level, message, annotations } = Logger.formatStructured.log(options);
          entries.push({ level, message, annotations });
        }),
      ],
      { mergeWithExisting: false },
    );
    return { entries, layer };
  };

  test("passes no thread notice to ensureReady", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ state: "stopped" });
      yield* planFor(harness, ["update-ref", "refs/heads/x", "abc"]);
      assert.deepStrictEqual(harness.ensureInputs, [{ projectId: projectA }]);
    }));

  test("logs one info line for three concurrent fetches that wait on one start", () =>
    Effect.gen(function* () {
      const logs = captureLogs();
      yield* Effect.gen(function* () {
        const harness = yield* makeHarness({ state: "stopped", gateEnsureReady: true });
        const fibers = yield* Effect.forEach([1, 2, 3], () =>
          Effect.forkChild(planFor(harness, ["fetch", "origin"])),
        );
        yield* Queue.take(harness.ensureCalled);
        yield* Queue.take(harness.ensureCalled);
        yield* Queue.take(harness.ensureCalled);
        yield* harness.releaseEnsureReady;
        yield* Effect.forEach(fibers, Fiber.join);
      }).pipe(Effect.provide(logs.layer));
      const infos = logs.entries.filter((entry) => entry.level === "INFO");
      assert.equal(infos.length, 1);
      assert.deepInclude(infos[0]!.annotations, {
        runtimeId: "dev",
        runtimeName: "Devcontainer (dev)",
        projectRoot: fixture.main,
        gitSubcommand: "fetch",
      });
    }));

  test("logs nothing when the runtime is already running", () =>
    Effect.gen(function* () {
      const logs = captureLogs();
      yield* Effect.gen(function* () {
        const harness = yield* makeHarness({ state: "running" });
        yield* planFor(harness, ["fetch", "origin"]);
        assert.equal(harness.ensureInputs.length, 1);
      }).pipe(Effect.provide(logs.layer));
      assert.deepStrictEqual(logs.entries, []);
    }));
});

describe("RuntimeGitRouter temp directory", () => {
  test("is the common dir's t3code-tmp for a routed project, from a worktree too", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const expected = NodePath.join(fixture.main, ".git", "t3code-tmp");
      assert.equal(yield* harness.router.tempDirectory(fixture.main), expected);
      assert.equal(yield* harness.router.tempDirectory(fixture.linked), expected);
      assert.isTrue(NodeFS.statSync(expected).isDirectory());
    }));

  test("is undefined for a host project and for an unrelated repository", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      assert.isUndefined(yield* harness.router.tempDirectory(fixture.other));
      harness.resolution.current = { kind: "host", source: "chosen" };
      yield* harness.pushSettings(settingsWith({ [runtimeId]: harness.runtime }));
      assert.isUndefined(yield* harness.router.tempDirectory(fixture.main));
    }));

  test("is undefined when the project routes git nowhere", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ runtime: runtimeWith({ git: "none" }) });
      assert.isUndefined(yield* harness.router.tempDirectory(fixture.main));
    }));

  test("reads the installed router through the slot and answers undefined without one", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const expected = NodePath.join(fixture.main, ".git", "t3code-tmp");
      assert.equal(
        yield* runtimeGitTempDirectory(fixture.main).pipe(
          Effect.provideService(GitRuntimeRouterSlot, { current: harness.router }),
        ),
        expected,
      );
      assert.isUndefined(
        yield* runtimeGitTempDirectory(fixture.main).pipe(
          Effect.provideService(GitRuntimeRouterSlot, { current: undefined }),
        ),
      );
    }));
});

describe("RuntimeGitRouter read-only routing", () => {
  const probe = ["rev-parse", "--is-inside-work-tree"];

  const cases = [
    { routes: {}, state: "running", inRuntime: true },
    { routes: { gitWhenStopped: "host" }, state: "stopped", inRuntime: false },
    { routes: { gitWhenStopped: "start" }, state: "stopped", inRuntime: true },
    { routes: { gitWhenStopped: "fail" }, state: "stopped", inRuntime: true },
    { routes: { git: "hooks" }, state: "running", inRuntime: false },
  ] as const;

  test("answers as a read-only call would route now, starting nothing", () =>
    Effect.gen(function* () {
      for (const { routes, state, inRuntime } of cases) {
        const harness = yield* makeHarness({ runtime: runtimeWith(routes), state });
        assert.equal(
          yield* harness.router.routesReadsToRuntime(fixture.main),
          inRuntime,
          `${JSON.stringify(routes)} while ${state}`,
        );
        assert.deepStrictEqual(harness.ensureInputs, []);
        if (state === "running") {
          assert.equal(tagOf(yield* planFor(harness, probe)), inRuntime ? "routed" : "host:none");
        }
      }
    }));

  test("answers false for a host project and through the slot without a router", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      assert.isTrue(
        yield* runsGitInRuntime(fixture.main).pipe(
          Effect.provideService(GitRuntimeRouterSlot, { current: harness.router }),
        ),
      );
      assert.isFalse(
        yield* runsGitInRuntime(fixture.main).pipe(
          Effect.provideService(GitRuntimeRouterSlot, { current: undefined }),
        ),
      );
      harness.resolution.current = { kind: "host", source: "chosen" };
      yield* harness.pushSettings(settingsWith({ [runtimeId]: harness.runtime }));
      assert.isFalse(yield* harness.router.routesReadsToRuntime(fixture.main));
    }));
});

describe("RuntimeGitRouter GitRoutedLike", () => {
  const configRead = ["config", "--null", "--get-regexp", "^hook\\."];

  test("a config read routes like the commit it guards under hooks", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ runtime: runtimeWith({ git: "hooks" }) });
      const like = (routedLike: ReadonlyArray<string>) =>
        planFor(harness, configRead).pipe(Effect.provideService(GitRoutedLike, routedLike));
      const guarded = yield* like(["commit"]);
      assert.equal(tagOf(guarded), "routed");
      assert.equal(guarded._tag === "routed" && guarded.subcommand, "config");
      assert.equal(tagOf(yield* like(["-c", "core.hooksPath=/dev/null", "commit"])), "host:none");
      assert.equal(tagOf(yield* planFor(harness, configRead)), "host:none");
    }));
});

describe("RuntimeGitRouter hooks mode events", () => {
  const hooksDirectory = () => NodePath.join(fixture.main, ".git", "hooks");
  const hookRuntime = () => runtimeWith({ git: "hooks" });

  test("routes update-ref once a reference-transaction hook exists", () =>
    Effect.gen(function* () {
      const hook = NodePath.join(hooksDirectory(), "reference-transaction");
      NodeFS.mkdirSync(hooksDirectory(), { recursive: true });
      NodeFS.writeFileSync(hook, "#!/bin/sh\n", { mode: 0o755 });
      yield* Effect.gen(function* () {
        const harness = yield* makeHarness({ runtime: hookRuntime() });
        assert.equal(
          tagOf(yield* planFor(harness, ["update-ref", "refs/heads/x", "abc"])),
          "routed",
        );
        assert.equal(tagOf(yield* planFor(harness, ["status"])), "host:none");
      }).pipe(Effect.ensuring(Effect.sync(() => NodeFS.rmSync(hook, { force: true }))));
    }));

  test("keeps update-ref on the host when no such hook exists", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ runtime: hookRuntime() });
      assert.equal(
        tagOf(yield* planFor(harness, ["update-ref", "refs/heads/x", "abc"])),
        "host:none",
      );
    }));

  test("routes status once core.fsmonitor is a hook command", () =>
    Effect.gen(function* () {
      git(fixture.main, "config", "core.fsmonitor", "/opt/fsmonitor-hook");
      yield* Effect.gen(function* () {
        const harness = yield* makeHarness({ runtime: hookRuntime() });
        assert.equal(tagOf(yield* planFor(harness, ["status"])), "routed");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => git(fixture.main, "config", "--unset", "core.fsmonitor")),
        ),
      );
    }));

  test("treats a boolean core.fsmonitor as no hook", () =>
    Effect.gen(function* () {
      git(fixture.main, "config", "core.fsmonitor", "false");
      yield* Effect.gen(function* () {
        const harness = yield* makeHarness({ runtime: hookRuntime() });
        assert.equal(tagOf(yield* planFor(harness, ["status"])), "host:none");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => git(fixture.main, "config", "--unset", "core.fsmonitor")),
        ),
      );
    }));
});

describe("RuntimeGitRouter owning project", () => {
  const scratch = (name: string) => NodePath.join(fixture.base, name);
  const rootOf = (harness: Effect.Success<ReturnType<typeof makeHarness>>, cwd: string) =>
    harness.router.routedProject(cwd).pipe(Effect.map((project) => project?.projectRoot));

  test("matches a project stored by a symlink through the real path", () =>
    Effect.gen(function* () {
      const link = scratch("link-to-main");
      NodeFS.symlinkSync(fixture.main, link);
      const harness = yield* makeHarness({ rows: [{ projectId: projectA, workspaceRoot: link }] });
      assert.equal(yield* rootOf(harness, fixture.main), link);
    }));

  test("matches a project stored by its real path from a symlinked cwd", () =>
    Effect.gen(function* () {
      const link = scratch("link-to-main-reverse");
      NodeFS.symlinkSync(fixture.main, link);
      const harness = yield* makeHarness({
        rows: [{ projectId: projectA, workspaceRoot: fixture.main }],
      });
      assert.equal(yield* rootOf(harness, NodePath.join(link, "packages", "app")), fixture.main);
    }));

  test("matches a submodule to its superproject", () =>
    Effect.gen(function* () {
      const source = scratch("submodule-source");
      const superproject = scratch("superproject");
      NodeFS.mkdirSync(source);
      NodeFS.writeFileSync(NodePath.join(source, "a.txt"), "a\n");
      git(source, "init", "-q");
      git(source, "add", ".");
      git(source, "commit", "-q", "-m", "initial");
      NodeFS.mkdirSync(superproject);
      git(superproject, "init", "-q");
      git(
        superproject,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        source,
        "sub",
      );
      const harness = yield* makeHarness({
        rows: [{ projectId: projectA, workspaceRoot: superproject }],
      });
      const project = yield* harness.router.routedProject(NodePath.join(superproject, "sub"));
      assert.equal(project?.projectRoot, superproject);
      assert.equal(project?.gitCommonDir, NodePath.join(superproject, ".git", "modules", "sub"));
    }));

  test("matches a nested repository to the project above it", () =>
    Effect.gen(function* () {
      const nested = NodePath.join(fixture.main, "vendor", "x");
      NodeFS.mkdirSync(nested, { recursive: true });
      yield* Effect.gen(function* () {
        git(nested, "init", "-q");
        const harness = yield* makeHarness({
          rows: [{ projectId: projectA, workspaceRoot: fixture.main }],
        });
        assert.equal(yield* rootOf(harness, nested), fixture.main);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() =>
            NodeFS.rmSync(NodePath.join(fixture.main, "vendor"), { recursive: true, force: true }),
          ),
        ),
      );
    }));
});

describe("RuntimeGitRouter version key", () => {
  test("is host for an unrelated repository, the runtime while running, and undefined when reads go to the host", () =>
    Effect.gen(function* () {
      const running = yield* makeHarness({ state: "running" });
      assert.equal(yield* running.router.versionKey(fixture.other), "host");
      assert.equal(
        yield* running.router.versionKey(fixture.main),
        runtimeKey(runtimeId, fixture.main),
      );
      const stopped = yield* makeHarness({
        runtime: runtimeWith({ gitWhenStopped: "host" }),
        state: "stopped",
      });
      assert.isUndefined(yield* stopped.router.versionKey(fixture.main));
    }));

  test("answers host through the slot without a router", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* runtimeGitVersionKey(fixture.main).pipe(
          Effect.provideService(GitRuntimeRouterSlot, { current: undefined }),
        ),
        "host",
      );
    }));
});

describe("RuntimeGitRouter background blocking", () => {
  test("is blocked for a routed project whose runtime is not running", () =>
    Effect.gen(function* () {
      const stopped = yield* makeHarness({ state: "stopped" });
      assert.isTrue(yield* stopped.router.backgroundBlocked(fixture.main));
      assert.isFalse(yield* stopped.router.backgroundBlocked(fixture.other));
      const running = yield* makeHarness({ state: "running" });
      assert.isFalse(yield* running.router.backgroundBlocked(fixture.main));
    }));

  test("the slot skips background work only for a configured, routed, stopped project", () =>
    Effect.gen(function* () {
      const stopped = yield* makeHarness({ state: "stopped" });
      const skips = (cwd: string, router = stopped.router) =>
        runtimeGitSkipsBackground(cwd).pipe(
          Effect.provideService(GitRuntimeRouterSlot, { current: router }),
        );
      assert.isTrue(yield* skips(fixture.main));
      assert.isFalse(yield* skips(fixture.other));
      const unconfigured = yield* makeHarness({
        settings: settingsWith({}),
        state: "stopped",
        dyingStore: true,
      });
      assert.isFalse(yield* skips(fixture.main, unconfigured.router));
      assert.isFalse(
        yield* runtimeGitSkipsBackground(fixture.main).pipe(
          Effect.provideService(GitRuntimeRouterSlot, { current: undefined }),
        ),
      );
    }));
});

describe("RuntimeGitRouter start refusal", () => {
  test("names the refusal for a stopped routed project and none otherwise", () =>
    Effect.gen(function* () {
      const refused = yield* makeHarness({ state: "stopped", startBlocker: "start-not-approved" });
      assert.deepStrictEqual(yield* refused.router.startRefusal(fixture.main), {
        runtimeName: "Devcontainer (dev)",
        reason: "start-not-approved",
      });
      assert.isUndefined(yield* refused.router.startRefusal(fixture.other));
      const stopped = yield* makeHarness({ state: "stopped", startBlocker: "stopped" });
      assert.equal((yield* stopped.router.startRefusal(fixture.main))?.reason, "stopped");
      const running = yield* makeHarness({ state: "running", startBlocker: "stopped" });
      assert.isUndefined(yield* running.router.startRefusal(fixture.main));
      const approved = yield* makeHarness({ state: "stopped" });
      assert.isUndefined(
        yield* runtimeGitStartRefusal(fixture.main).pipe(
          Effect.provideService(GitRuntimeRouterSlot, { current: approved.router }),
        ),
      );
    }));
});

describe("RuntimeGitRouter worktree layout target", () => {
  test("starts the runtime and answers its target, and answers nothing for a host project", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ state: "stopped" });
      const target = yield* harness.router.worktreeLayoutTarget(fixture.main);
      assert.equal(target?.projectRoot, fixture.main);
      assert.equal(harness.ensureInputs.length, 1);
      assert.deepStrictEqual(harness.worktreeChanges, [projectA]);
      assert.isUndefined(yield* harness.router.worktreeLayoutTarget(fixture.other));
      const none = yield* makeHarness({ runtime: runtimeWith({ git: "none" }) });
      assert.isUndefined(yield* none.router.worktreeLayoutTarget(fixture.main));
    }));
});

describe("RuntimeGitRouter under GitOnHost", () => {
  test("every slot helper answers as without a router while GitOnHost is true", () =>
    Effect.gen(function* () {
      const stopped = yield* makeHarness({ state: "stopped", startBlocker: "start-not-approved" });
      const running = yield* makeHarness({ state: "running" });
      const onHost = <A, E, R>(effect: Effect.Effect<A, E, R>, harness: typeof stopped) =>
        effect.pipe(
          Effect.provideService(GitRuntimeRouterSlot, { current: harness.router }),
          Effect.provideService(GitOnHost, true),
        );
      assert.isFalse(yield* onHost(runsGitInRuntime(fixture.main), running));
      assert.equal(yield* onHost(runtimeGitVersionKey(fixture.main), running), "host");
      assert.isFalse(yield* onHost(runtimeGitSkipsBackground(fixture.main), stopped));
      assert.isUndefined(yield* onHost(runtimeGitTempDirectory(fixture.main), stopped));
      assert.isUndefined(yield* onHost(runtimeGitStartRefusal(fixture.main), stopped));
      assert.isUndefined(yield* onHost(runtimeForWorktreeLayout(fixture.main), stopped));
      assert.deepStrictEqual(stopped.ensureInputs, []);
      assert.deepStrictEqual(stopped.worktreeChanges, []);
      assert.deepStrictEqual(running.ensureInputs, []);
      assert.deepStrictEqual(running.worktreeChanges, []);
    }));
});

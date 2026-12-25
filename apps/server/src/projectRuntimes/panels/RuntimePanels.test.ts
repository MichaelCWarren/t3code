import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  RuntimePanelCounts,
  RuntimePanelSubscriptionInput,
  RuntimePanelUpdate,
} from "@t3tools/contracts/projectRuntimePanels";
import { PROJECT_RUNTIME_PRESETS } from "@t3tools/contracts/projectRuntimePresets";
import type { ProjectRuntimeConfig, ProjectRuntimeId } from "@t3tools/contracts/projectRuntimes";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ProjectionStoreTestkit from "../../orchestration-v2/ProjectionStore.testkit.ts";
import { ProcessRunner, type ProcessRunInput, type ProcessRunOutput } from "../../processRunner.ts";
import {
  ProjectRuntimeResolver,
  type ProjectRuntimeResolution,
} from "../ProjectRuntimeResolver.ts";
import * as RuntimeServiceTestkit from "../RuntimeService.testkit.ts";
import * as RuntimePanels from "./RuntimePanels.ts";

const projectId = ProjectId.make("project-a");
const otherProject = ProjectId.make("project-b");
const threadId = ThreadId.make("thread-a");
const runtimeId = "dev" as ProjectRuntimeId;
const REFRESH_SECONDS = 3;

const devRuntime = PROJECT_RUNTIME_PRESETS.find((preset) => preset.id === "dev")!.runtime;

const subscription = {
  projectId,
  runtimeId,
  panelId: "usher",
} satisfies RuntimePanelSubscriptionInput;

const output = (overrides: Partial<ProcessRunOutput> = {}): ProcessRunOutput => ({
  stdout: "",
  stderr: "",
  code: 0 as ProcessRunOutput["code"],
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
  ...overrides,
});

const panelJson = (jobIds: ReadonlyArray<string>) =>
  JSON.stringify({
    version: 1,
    summary: [],
    sections: [
      {
        id: "jobs",
        title: "Jobs",
        rows: jobIds.map((id) => ({
          id,
          label: `Job ${id}`,
          state: "queued",
          actions: ["cancel"],
        })),
      },
    ],
  });

const exit = (code: number, stderr: string) =>
  output({ code: code as ProcessRunOutput["code"], stderr });

const scenario = <A, E>(
  options: {
    readonly runtime?: ProjectRuntimeConfig;
    readonly resolution?: ProjectRuntimeResolution;
    readonly runtimeState?: "running" | "stopped";
    /** The project and worktree of `threadId`; `null` is a draft thread with no shell. */
    readonly threadShell?: {
      readonly projectId: ProjectId;
      readonly worktreePath: string | null;
    } | null;
    /** Receives the 0-based call number and the command it runs. */
    readonly script: (call: number, input: ProcessRunInput) => ProcessRunOutput;
  },
  body: (context: {
    readonly panels: RuntimePanels.RuntimePanels["Service"];
    readonly calls: ReadonlyArray<ProcessRunInput>;
    readonly runtimeStarts: () => number;
    readonly reports: ReadonlyArray<{ readonly code: number | null; readonly markerSeen: boolean }>;
  }) => Effect.Effect<A, E>,
) => {
  const calls: Array<ProcessRunInput> = [];
  const reports: Array<{ code: number | null; markerSeen: boolean }> = [];
  let runtimeStarts = 0;
  const runtime = options.runtime ?? devRuntime;
  const threadShell = options.threadShell;
  const seeded = Layer.effectDiscard(
    Effect.gen(function* () {
      for (const id of [projectId, otherProject]) {
        yield* ProjectionStoreTestkit.createProject({ projectId: id, workspaceRoot: "/work/app" });
      }
      if (threadShell) yield* ProjectionStoreTestkit.createThread({ threadId, ...threadShell });
    }).pipe(Effect.orDie),
  ).pipe(Layer.provideMerge(ProjectionStoreTestkit.layerMemory));
  const layer = RuntimePanels.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          ProcessRunner,
          ProcessRunner.of({
            run: (input) =>
              Effect.sync(() => {
                calls.push(input);
                return options.script(calls.length - 1, input);
              }),
          }),
        ),
        Layer.succeed(
          ProjectRuntimeResolver,
          ProjectRuntimeResolver.of({
            resolve: () =>
              Effect.succeed(
                options.resolution ?? {
                  kind: "runtime",
                  source: "chosen",
                  runtimeId,
                  runtime,
                },
              ),
            resolveAll: (inputs) =>
              Effect.succeed(
                inputs.map(() => options.resolution ?? { kind: "host", source: "auto" }),
              ),
            detect: () => Effect.succeed(null),
          }),
        ),
        RuntimeServiceTestkit.layerTestWith({
          runState: () => Effect.succeed(options.runtimeState ?? "running"),
          reportExecExit: ({ code, markerSeen }) =>
            Effect.sync(() => void reports.push({ code, markerSeen })),
          ensureReady: () =>
            Effect.sync(() => {
              runtimeStarts += 1;
              return null;
            }),
          start: (id) =>
            Effect.sync(() => {
              runtimeStarts += 1;
              return RuntimeServiceTestkit.runtimeState({
                projectId: id,
                runtimeId,
                state: "running",
              });
            }),
        }),
        seeded,
      ),
    ),
  );
  return Effect.gen(function* () {
    const panels = yield* RuntimePanels.RuntimePanels;
    return yield* body({ panels, calls, reports, runtimeStarts: () => runtimeStarts });
  }).pipe(Effect.provide(layer), Effect.scoped);
};

/** Collects updates in a fiber and leaves the subscription open until the fiber is interrupted. */
const collect = (
  panels: RuntimePanels.RuntimePanels["Service"],
  input: RuntimePanelSubscriptionInput = subscription,
) =>
  Effect.gen(function* () {
    const updates: Array<RuntimePanelUpdate> = [];
    const fiber = yield* panels.stream(input).pipe(
      Stream.runForEach((update) => Effect.sync(() => void updates.push(update))),
      Effect.forkChild,
    );
    // The stream opens the poller, the poller runs once, and the update reaches the subscriber.
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    return { updates, fiber };
  });

const changingScript = (call: number) => output({ stdout: panelJson([`job-${call}`]) });

it.effect("two subscribers to one key cause one run per interval and none after both end", () =>
  scenario({ script: changingScript }, ({ panels, calls }) =>
    Effect.gen(function* () {
      const first = yield* collect(panels);
      const second = yield* collect(panels);
      assert.equal(calls.length, 1);

      yield* TestClock.adjust(`${REFRESH_SECONDS} seconds`);
      assert.equal(calls.length, 2);
      assert.equal(first.updates.length, 2);
      assert.equal(second.updates.length, 2);

      yield* Fiber.interrupt(first.fiber);
      yield* TestClock.adjust(`${REFRESH_SECONDS} seconds`);
      assert.equal(calls.length, 3);

      yield* Fiber.interrupt(second.fiber);
      yield* TestClock.adjust(`${REFRESH_SECONDS * 5} seconds`);
      assert.equal(calls.length, 3);
    }),
  ),
);

it.effect("a late subscriber starts with the cached snapshot and causes no run", () =>
  scenario({ script: changingScript }, ({ panels, calls }) =>
    Effect.gen(function* () {
      const early = yield* collect(panels);
      const late = yield* collect(panels);
      assert.equal(calls.length, 1);
      assert.deepEqual(late.updates, early.updates);
      assert.equal(late.updates.length, 1);
      yield* Fiber.interrupt(early.fiber);
      yield* Fiber.interrupt(late.fiber);
    }),
  ),
);

it.effect("a failed run keeps the last good result and reports the error", () =>
  scenario(
    {
      script: (call) =>
        call === 0 ? output({ stdout: panelJson(["job-1"]) }) : exit(127, "usher: not found"),
    },
    ({ panels }) =>
      Effect.gen(function* () {
        const { updates, fiber } = yield* collect(panels);
        yield* TestClock.adjust(`${REFRESH_SECONDS} seconds`);
        assert.equal(updates.length, 2);
        const [good, failed] = updates;
        assert.isNull(good?.error);
        assert.equal(failed?.error, "usher: not found (exit 127)");
        assert.deepEqual(failed?.result, good?.result);
        assert.equal(failed?.resultAt, good?.resultAt);
        assert.notEqual(failed?.errorAt, failed?.resultAt);
        yield* Fiber.interrupt(fiber);
      }),
  ),
);

it.effect("identical output on two runs publishes once", () =>
  scenario({ script: () => output({ stdout: panelJson(["job-1"]) }) }, ({ panels, calls }) =>
    Effect.gen(function* () {
      const { updates, fiber } = yield* collect(panels);
      yield* TestClock.adjust(`${REFRESH_SECONDS * 3} seconds`);
      assert.equal(calls.length, 4);
      assert.equal(updates.length, 1);
      yield* Fiber.interrupt(fiber);
    }),
  ),
);

it.effect("counts publish only when the number of running or queued rows changes", () =>
  scenario(
    {
      script: (call) =>
        output({ stdout: panelJson(call === 0 ? ["job-1"] : call === 1 ? ["job-2"] : ["a", "b"]) }),
    },
    ({ panels, calls }) =>
      Effect.gen(function* () {
        const counts: Array<RuntimePanelCounts> = [];
        const fiber = yield* panels.streamCounts(subscription).pipe(
          Stream.runForEach((update) => Effect.sync(() => void counts.push(update))),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust(`${REFRESH_SECONDS * 2} seconds`);
        assert.equal(calls.length, 3);
        assert.deepEqual(counts, [
          { running: 0, queued: 1, error: null },
          { running: 0, queued: 2, error: null },
        ]);
        yield* Fiber.interrupt(fiber);
      }),
  ),
);

it.effect("a subscription for another runtime fails with runtime-mismatch and runs nothing", () =>
  scenario({ script: changingScript }, ({ panels, calls }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        Stream.runDrain(panels.stream({ ...subscription, runtimeId: "other" as ProjectRuntimeId })),
      );
      assert.equal(error.reason, "runtime-mismatch");
      assert.equal(calls.length, 0);
    }),
  ),
);

it.effect("a missing runtime fails with unknown-runtime and runs nothing", () =>
  scenario(
    {
      resolution: { kind: "missing", runtimeId: "dev", from: "settings", reason: "not-configured" },
      script: changingScript,
    },
    ({ panels, calls }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(Stream.runDrain(panels.stream(subscription)));
        assert.equal(error.reason, "unknown-runtime");
        assert.equal(calls.length, 0);
      }),
  ),
);

const cancelInput = {
  ...subscription,
  sectionId: "jobs",
  rowId: "job-7",
  actionId: "cancel",
};

const cancelScript = (cancelOutput: ProcessRunOutput) => (call: number, input: ProcessRunInput) =>
  input.args?.[0] === "cancel" ? cancelOutput : output({ stdout: panelJson(["job-7"]) });

const isCancel = (input: ProcessRunInput) => input.args?.[0] === "cancel";

/** Lets the poller woken by an action run its poll. */
const settle = Effect.gen(function* () {
  yield* Effect.yieldNow;
  yield* Effect.yieldNow;
  yield* Effect.yieldNow;
});

it.effect(
  "runAction rejects an undeclared action and an unlisted row without running anything",
  () =>
    scenario({ script: cancelScript(output()) }, ({ panels, calls }) =>
      Effect.gen(function* () {
        const { fiber } = yield* collect(panels);
        const runsBefore = calls.length;
        const undeclared = yield* Effect.flip(
          panels.runAction({ ...cancelInput, actionId: "nuke" }),
        );
        assert.equal(undeclared.reason, "unknown-action");
        const unlisted = yield* Effect.flip(panels.runAction({ ...cancelInput, rowId: "job-99" }));
        assert.equal(unlisted.reason, "row-not-found");
        assert.equal(calls.length, runsBefore);
        yield* Fiber.interrupt(fiber);
      }),
    ),
);

it.effect("runAction runs the preset's cancel command, then wakes the poller at once", () =>
  scenario({ script: cancelScript(output()) }, ({ panels, calls }) =>
    Effect.gen(function* () {
      const { fiber } = yield* collect(panels);
      const result = yield* panels.runAction(cancelInput);
      yield* settle;
      assert.deepEqual(result, { _tag: "Succeeded" });
      assert.equal(calls.length, 3);
      assert.deepEqual(
        [calls[1]?.command, ...(calls[1]?.args ?? [])],
        ["usherd", "cancel", "job-7", "--note", "Cancelled from T3"],
      );
      assert.deepEqual(calls[2]?.args, ["status", "--format", "t3-panel"]);
      yield* Fiber.interrupt(fiber);
    }),
  ),
);

it.effect("a failed runAction returns the stderr line and still wakes the poller at once", () =>
  scenario({ script: cancelScript(exit(1, "unknown job\n")) }, ({ panels, calls }) =>
    Effect.gen(function* () {
      const { fiber } = yield* collect(panels);
      const result = yield* panels.runAction(cancelInput);
      yield* settle;
      assert.deepEqual(result, { _tag: "Failed", message: "unknown job", exitCode: 1 });
      assert.equal(calls.length, 3);
      yield* Fiber.interrupt(fiber);
    }),
  ),
);

it.effect("runAction with no subscriber polls once to check the row and leaves no cache", () =>
  scenario({ script: cancelScript(output()) }, ({ panels, calls }) =>
    Effect.gen(function* () {
      const result = yield* panels.runAction(cancelInput);
      assert.deepEqual(result, { _tag: "Succeeded" });
      yield* settle;
      assert.equal(calls.length, 2);
      assert.isTrue(isCancel(calls[1]!));

      const { updates, fiber } = yield* collect(panels);
      assert.equal(calls.length, 3);
      assert.equal(updates.length, 1);
      yield* Fiber.interrupt(fiber);
    }),
  ),
);

it.effect("runAction refuses with panel-failed once the last poll failed, and runs nothing", () => {
  let polls = 0;
  return scenario(
    {
      script: (_call, input) => {
        if (isCancel(input)) return output();
        polls += 1;
        return polls === 1 ? output({ stdout: panelJson(["job-7"]) }) : exit(1, "usher down\n");
      },
    },
    ({ panels, calls }) =>
      Effect.gen(function* () {
        const { fiber } = yield* collect(panels);
        yield* TestClock.adjust(`${REFRESH_SECONDS} seconds`);
        const error = yield* Effect.flip(panels.runAction(cancelInput));
        assert.equal(error.reason, "panel-failed");
        assert.equal(calls.filter(isCancel).length, 0);
        yield* Fiber.interrupt(fiber);
      }),
  );
});

it.effect("runAction with no subscriber rejects a row the fresh poll no longer lists", () => {
  let polls = 0;
  return scenario(
    {
      script: (_call, input) => {
        if (isCancel(input)) return output();
        polls += 1;
        return output({ stdout: panelJson([polls === 1 ? "job-7" : "job-8"]) });
      },
    },
    ({ panels, calls }) =>
      Effect.gen(function* () {
        const { fiber } = yield* collect(panels);
        yield* Fiber.interrupt(fiber);
        const error = yield* Effect.flip(panels.runAction(cancelInput));
        assert.equal(error.reason, "row-not-found");
        assert.equal(calls.filter(isCancel).length, 0);
      }),
  );
});

it.effect("a runtime panel on a stopped runtime reports it and never starts the runtime", () =>
  scenario(
    {
      runtimeState: "stopped",
      runtime: {
        ...devRuntime,
        panels: [{ ...devRuntime.panels![0]!, runIn: "runtime" }],
      },
      script: changingScript,
    },
    ({ panels, calls, runtimeStarts }) =>
      Effect.gen(function* () {
        const { updates, fiber } = yield* collect(panels);
        assert.equal(updates[0]?.error, "Runtime is stopped");
        assert.isNull(updates[0]?.result);
        assert.equal(calls.length, 0);
        assert.equal(runtimeStarts(), 0);
        yield* Fiber.interrupt(fiber);
      }),
  ),
);

const runtimePanelRuntime: ProjectRuntimeConfig = {
  ...devRuntime,
  panels: [{ ...devRuntime.panels![0]!, runIn: "runtime" }],
};

const execIdIn = (input: ProcessRunInput) =>
  /exec=([0-9a-f-]{36})/.exec((input.args ?? []).join("\n"))![1]!;

const markerFor = (input: ProcessRunInput) =>
  `T3_RUNTIME_PROCESS pid=5 pgid=5 exec=${execIdIn(input)}\n`;

it.effect("an exit 125 before the marker is reported as the runtime failing", () =>
  scenario(
    { runtime: runtimePanelRuntime, script: () => exit(125, "container is gone\n") },
    ({ panels, reports }) =>
      Effect.gen(function* () {
        const { updates, fiber } = yield* collect(panels);
        assert.deepEqual(reports, [{ code: 125, markerSeen: false }]);
        assert.include(updates[0]?.error ?? "", "container is gone");
        yield* Fiber.interrupt(fiber);
      }),
  ),
);

it.effect("an exit 125 after the marker is the command's own and reports nothing", () =>
  scenario(
    {
      runtime: runtimePanelRuntime,
      script: (_call, input) => exit(125, `${markerFor(input)}boom\n`),
    },
    ({ panels, reports }) =>
      Effect.gen(function* () {
        const { updates, fiber } = yield* collect(panels);
        assert.deepEqual(reports, []);
        assert.include(updates[0]?.error ?? "", "boom");
        assert.notInclude(updates[0]?.error ?? "", "T3_RUNTIME_PROCESS");
        yield* Fiber.interrupt(fiber);
      }),
  ),
);

it.effect("a missing folder inside the runtime keeps its own message and reports nothing", () =>
  scenario(
    {
      runtime: runtimePanelRuntime,
      script: (_call, input) =>
        exit(126, `${markerFor(input)}T3_RUNTIME_CWD_MISSING exec=${execIdIn(input)}\n`),
    },
    ({ panels, reports }) =>
      Effect.gen(function* () {
        const { updates, fiber } = yield* collect(panels);
        assert.deepEqual(reports, []);
        assert.include(
          updates[0]?.error ?? "",
          "The project folder is not available in the runtime",
        );
        yield* Fiber.interrupt(fiber);
      }),
  ),
);

it.effect("counts report a first poll that fails as zero with the error", () =>
  scenario({ script: () => exit(127, "usher: not found") }, ({ panels }) =>
    Effect.gen(function* () {
      const counts: Array<RuntimePanelCounts> = [];
      const fiber = yield* panels.streamCounts(subscription).pipe(
        Stream.runForEach((update) => Effect.sync(() => void counts.push(update))),
        Effect.forkChild,
      );
      yield* settle;
      assert.deepEqual(counts, [{ running: 0, queued: 0, error: "usher: not found (exit 127)" }]);
      yield* Fiber.interrupt(fiber);
    }),
  ),
);

it.effect("counts report a later failure with the last good counts, then clear on recovery", () =>
  scenario(
    {
      script: (call) =>
        call === 1 ? exit(127, "usher: not found") : output({ stdout: panelJson(["job-1"]) }),
    },
    ({ panels }) =>
      Effect.gen(function* () {
        const counts: Array<RuntimePanelCounts> = [];
        const fiber = yield* panels.streamCounts(subscription).pipe(
          Stream.runForEach((update) => Effect.sync(() => void counts.push(update))),
          Effect.forkChild,
        );
        yield* settle;
        yield* TestClock.adjust(`${REFRESH_SECONDS * 2} seconds`);
        assert.deepEqual(counts, [
          { running: 0, queued: 1, error: null },
          { running: 0, queued: 1, error: "usher: not found (exit 127)" },
          { running: 0, queued: 1, error: null },
        ]);
        yield* Fiber.interrupt(fiber);
      }),
  ),
);

const threadRows = [
  { id: "1", label: "build", state: "running", threadId: "thread-a" },
  { id: "2", label: "test", state: "queued", threadId: "thread-a" },
  { id: "3", label: "lint", state: "queued", threadId: "thread-b" },
  { id: "4", label: "done", state: "ok", threadId: "thread-b" },
  { id: "5", label: "manual", state: "running" },
  { id: "6", label: "odd", state: "queued", threadId: "__proto__" },
];

it.effect("counts split rows by the thread each names, whatever the ids or row order", () =>
  scenario(
    {
      script: (call) =>
        output({
          stdout: JSON.stringify({
            version: 1,
            summary: [],
            sections: [
              {
                id: "jobs",
                title: "Jobs",
                rows: call === 0 ? threadRows : threadRows.toReversed(),
              },
            ],
          }),
        }),
    },
    ({ panels }) =>
      Effect.gen(function* () {
        const counts: Array<RuntimePanelCounts> = [];
        const fiber = yield* panels.streamCounts(subscription).pipe(
          Stream.runForEach((update) => Effect.sync(() => void counts.push(update))),
          Effect.forkChild,
        );
        yield* settle;
        yield* TestClock.adjust(`${REFRESH_SECONDS} seconds`);
        assert.deepEqual(counts, [
          {
            running: 2,
            queued: 3,
            error: null,
            threads: {
              ["__proto__"]: { running: 0, queued: 1 },
              "thread-a": { running: 1, queued: 1 },
              "thread-b": { running: 0, queued: 1 },
            },
          },
        ]);
        assert.isUndefined(Reflect.get({}, "queued"));
        yield* Fiber.interrupt(fiber);
      }),
  ),
);

it.effect("counts send an empty thread map when rows name threads but none is active", () =>
  scenario(
    {
      script: () =>
        output({
          stdout: JSON.stringify({
            version: 1,
            summary: [],
            sections: [
              {
                id: "jobs",
                title: "Jobs",
                rows: [{ id: "1", label: "done", state: "ok", threadId: "thread-a" }],
              },
            ],
          }),
        }),
    },
    ({ panels }) =>
      Effect.gen(function* () {
        const counts: Array<RuntimePanelCounts> = [];
        const fiber = yield* panels.streamCounts(subscription).pipe(
          Stream.runForEach((update) => Effect.sync(() => void counts.push(update))),
          Effect.forkChild,
        );
        yield* settle;
        assert.deepEqual(counts, [{ running: 0, queued: 0, error: null, threads: {} }]);
        yield* Fiber.interrupt(fiber);
      }),
  ),
);

const threadRuntime: ProjectRuntimeConfig = {
  ...devRuntime,
  panels: [
    {
      ...devRuntime.panels![0]!,
      args: ["usherd", "status", "--format", "t3-panel", "--thread", "{threadId}"],
    },
  ],
};
const threadSubscription = { ...subscription, threadId };

it.effect("a subscriber returning after everyone left does not see the stale snapshot", () =>
  scenario(
    {
      runtime: threadRuntime,
      threadShell: { projectId, worktreePath: null },
      script: changingScript,
    },
    ({ panels }) =>
      Effect.gen(function* () {
        const first = yield* collect(panels, threadSubscription);
        yield* Fiber.interrupt(first.fiber);
        const second = yield* collect(panels, threadSubscription);
        assert.deepEqual(
          second.updates[0]?.result?.sections[0]?.rows.map((row) => row.id),
          ["job-1"],
        );
        yield* Fiber.interrupt(second.fiber);
      }),
  ),
);

it.effect("a thread from another project fails runAction and stream with thread-mismatch", () =>
  scenario(
    {
      runtime: threadRuntime,
      threadShell: { projectId: otherProject, worktreePath: "/work/other" },
      script: cancelScript(output()),
    },
    ({ panels, calls }) =>
      Effect.gen(function* () {
        const action = yield* Effect.flip(panels.runAction({ ...cancelInput, threadId }));
        assert.equal(action.reason, "thread-mismatch");
        const streaming = yield* Stream.runDrain(panels.stream(threadSubscription)).pipe(
          Effect.forkChild,
        );
        yield* settle;
        const streamed = streaming.pollUnsafe();
        assert.isDefined(streamed);
        assert.include(JSON.stringify(streamed), "thread-mismatch");
        assert.equal(calls.length, 0);
      }),
  ),
);

it.effect("a thread with no shell still runs the action in the project root", () =>
  scenario(
    { runtime: threadRuntime, threadShell: null, script: cancelScript(output()) },
    ({ panels, calls }) =>
      Effect.gen(function* () {
        const result = yield* panels.runAction({ ...cancelInput, threadId });
        assert.deepEqual(result, { _tag: "Succeeded" });
        assert.equal(calls.filter(isCancel).length, 1);
      }),
  ),
);

it.effect("an action receives the thread id even when the panel does not use it", () =>
  scenario(
    {
      runtime: {
        ...devRuntime,
        panels: [
          {
            ...devRuntime.panels![0]!,
            actions: {
              cancel: {
                ...devRuntime.panels![0]!.actions!.cancel!,
                args: ["usherd", "cancel", "{rowId}", "--thread", "{threadId}"],
              },
            },
          },
        ],
      },
      threadShell: { projectId, worktreePath: "/work/app-wt" },
      script: cancelScript(output()),
    },
    ({ panels, calls }) =>
      Effect.gen(function* () {
        const result = yield* panels.runAction({ ...cancelInput, threadId });
        assert.deepEqual(result, { _tag: "Succeeded" });
        assert.deepEqual(calls.find(isCancel)?.args, ["cancel", "job-7", "--thread", "thread-a"]);
      }),
  ),
);

const dashRowRuntime = (runIn: "host" | "runtime"): ProjectRuntimeConfig => ({
  ...devRuntime,
  panels: [
    {
      ...devRuntime.panels![0]!,
      actions: { cancel: { ...devRuntime.panels![0]!.actions!.cancel!, runIn } },
    },
  ],
});

const dashRowScript = (_call: number, input: ProcessRunInput) =>
  input.args?.includes("status") === true && input.args.includes("t3-panel")
    ? output({ stdout: panelJson(["-rf"]) })
    : output();

it.effect("a host action on a row id starting with a dash fails unsafe-row and runs nothing", () =>
  scenario({ runtime: dashRowRuntime("host"), script: dashRowScript }, ({ panels, calls }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(panels.runAction({ ...cancelInput, rowId: "-rf" }));
      assert.equal(error.reason, "unsafe-row");
      assert.equal(calls.length, 1);
    }),
  ),
);

it.effect("a runtime action on a row id starting with a dash runs", () =>
  scenario({ runtime: dashRowRuntime("runtime"), script: dashRowScript }, ({ panels, calls }) =>
    Effect.gen(function* () {
      const result = yield* panels.runAction({ ...cancelInput, rowId: "-rf" });
      assert.deepEqual(result, { _tag: "Succeeded" });
      assert.equal(calls.length, 2);
      assert.include(calls[1]?.args ?? [], "-rf");
    }),
  ),
);

it.effect("projects sharing a runtime share one poller for the usher panel", () =>
  scenario({ script: changingScript }, ({ panels, calls }) =>
    Effect.gen(function* () {
      const first = yield* collect(panels);
      const second = yield* collect(panels, { ...subscription, projectId: otherProject });
      assert.equal(calls.length, 1);
      yield* TestClock.adjust(`${REFRESH_SECONDS} seconds`);
      assert.equal(calls.length, 2);
      yield* Fiber.interrupt(first.fiber);
      yield* Fiber.interrupt(second.fiber);
    }),
  ),
);

it.effect("a panel that uses a project placeholder polls once per project", () =>
  scenario(
    {
      runtime: {
        ...devRuntime,
        panels: [{ ...devRuntime.panels![0]!, args: ["usherd", "status", "{projectRoot}"] }],
      },
      script: changingScript,
    },
    ({ panels, calls }) =>
      Effect.gen(function* () {
        const first = yield* collect(panels);
        const second = yield* collect(panels, { ...subscription, projectId: otherProject });
        assert.equal(calls.length, 2);
        yield* TestClock.adjust(`${REFRESH_SECONDS} seconds`);
        assert.equal(calls.length, 4);
        yield* Fiber.interrupt(first.fiber);
        yield* Fiber.interrupt(second.fiber);
      }),
  ),
);

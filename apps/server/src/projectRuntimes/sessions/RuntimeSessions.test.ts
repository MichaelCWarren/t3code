import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { PROJECT_RUNTIME_PRESETS } from "@t3tools/contracts/projectRuntimePresets";
import type {
  ProjectRuntimeConfig,
  ProjectRuntimeId,
  ProjectRuntimeTarget,
} from "@t3tools/contracts/projectRuntimes";
import { RuntimeUnavailableError } from "@t3tools/contracts/projectRuntimeState";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as T3ProjectFileLoader from "../../project/T3ProjectFileLoader.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { RuntimeExecCleanup } from "../RuntimeExecCleanup.ts";
import * as ProjectRuntimeResolver from "../ProjectRuntimeResolver.ts";
import type { RuntimeService, RuntimeProgressEvent, RuntimeReady } from "../RuntimeService.ts";
import * as RuntimeServiceTestkit from "../RuntimeService.testkit.ts";
import { formatMcpUnreachableWarning } from "../runtimePathCheck.ts";
import { RuntimeProviderUnsupportedError } from "./errors.ts";
import {
  hostPathFromRuntime,
  keepProviderSessionId,
  make,
  prepareRuntimeSession,
  providerSessionIdForRunIn,
  runtimeFailureTitle,
  withRuntimeMcpEndpoint,
  type RuntimeStartNotice,
  type RuntimeSessionsShape,
} from "./RuntimeSessions.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

const projectId = ProjectId.make("project-a");
const runtimeId = "dev" as ProjectRuntimeId;
const projectRoot = "/Users/me/w/app";
const runtime: ProjectRuntimeConfig = PROJECT_RUNTIME_PRESETS[0]!.runtime;
const target: ProjectRuntimeTarget = { projectId, runtimeId, projectRoot, runtime };
const claudeInstance = ProviderInstanceId.make("claude");

const idAllocatorLayer = IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer));

const idleCleanup = RuntimeExecCleanup.of({
  remember: () => () => {},
  stopInside: () => Effect.void,
});

const sessionsWith = (
  input: {
    readonly settings?: DeepPartial<ServerSettings>;
    readonly runtimeService?: Partial<RuntimeService["Service"]>;
    readonly cleanup?: RuntimeExecCleanup["Service"];
  } = {},
) =>
  make.pipe(
    Effect.provide(
      Layer.mergeAll(
        ProjectRuntimeResolver.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              T3ProjectFileLoader.layer,
              ServerSettingsService.layerTest(input.settings ?? {}),
            ),
          ),
        ),
        RuntimeServiceTestkit.layerTestWith(input.runtimeService),
        Layer.succeed(RuntimeExecCleanup, input.cleanup ?? idleCleanup),
        ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      ).pipe(Layer.provide(NodeServices.layer)),
    ),
  );

const targetFor = (settings: DeepPartial<ServerSettings>, driver: string) =>
  Effect.gen(function* () {
    const sessions = yield* sessionsWith({ settings });
    return yield* sessions.target({
      projectId,
      workspaceRoot: projectRoot,
      driver: ProviderDriverKind.make(driver),
      instanceId: claudeInstance,
    });
  });

const runIn = (config: ProjectRuntimeConfig = runtime): DeepPartial<ServerSettings> => ({
  runIn: runtimeId,
  runtimes: { [runtimeId]: config },
});

it.effect("targets the project root for a Claude thread in a runtime", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* targetFor(runIn(), "claudeAgent"), target);
  }),
);

it.effect("does not target a runtime for a host project", () =>
  Effect.gen(function* () {
    assert.isUndefined(yield* targetFor({}, "claudeAgent"));
  }),
);

it.effect("does not target a runtime whose routes leave agents out", () =>
  Effect.gen(function* () {
    const hostAgents = { ...runtime, routes: { agents: false } };
    assert.isUndefined(yield* targetFor(runIn(hostAgents), "claudeAgent"));
  }),
);

it.effect("refuses a provider that cannot run in a runtime", () =>
  Effect.gen(function* () {
    const error = yield* targetFor(runIn(), "cursor").pipe(Effect.flip);
    assert.instanceOf(error, RuntimeProviderUnsupportedError);
    assert.equal(error.code, "t3_runtime_provider_unsupported");
    assert.isTrue(
      error.message.startsWith(`Grok Build can't run in ${runtime.displayName}.`),
      error.message,
    );
  }),
);

it.effect("fails instead of falling back to the host when the runtime is missing", () =>
  Effect.gen(function* () {
    const error = yield* targetFor({ runIn: runtimeId }, "claudeAgent").pipe(Effect.flip);
    assert.equal(error._tag, "RuntimeMissingError");
    assert.equal((error as { code: string }).code, "t3_runtime_missing");
  }),
);

const readyCalls = (input: { readonly fail?: boolean; readonly ready?: RuntimeReady } = {}) => {
  const calls: Array<string> = [];
  const extraPaths: Array<unknown> = [];
  const defaultHomes: Array<unknown> = [];
  const sessions = sessionsWith({
    runtimeService: {
      ensureReady: (ensure) => {
        calls.push("ensureReady");
        extraPaths.push(ensure.extraPaths);
        defaultHomes.push(ensure.defaultHome);
        return input.fail === true
          ? Effect.fail(
              new RuntimeUnavailableError({
                runtimeId,
                displayName: runtime.displayName,
                exitCode: 125,
              }),
            )
          : (ensure.onProgress?.({ _tag: "starting" } as RuntimeProgressEvent) ?? Effect.void).pipe(
              Effect.as(input.ready ?? null),
            );
      },
    },
  });
  return { calls, extraPaths, defaultHomes, sessions };
};

const providerSessionId = ProviderSessionId.make("session-1");
const prepareInput = (
  sessions: RuntimeSessionsShape,
  calls: Array<string>,
  live: boolean,
  notice?: RuntimeStartNotice,
  runtimeTarget: ProjectRuntimeTarget = target,
  driver?: string,
) => ({
  runtimeSessions: sessions,
  providerSessions: {
    isLive: () => Effect.succeed(live),
    releaseUnlessBusy: () =>
      Effect.sync(() => {
        calls.push("release");
        return true;
      }),
    otherWorkingThreads: () => Effect.succeed([]),
  },
  policy: { runtime: runtimeTarget },
  projectId,
  providerSessionId,
  threadId: ThreadId.make("thread-1"),
  providerThreadId: ProviderThreadId.make("provider-thread-1"),
  throughRunOrdinal: 1,
  ...(notice === undefined ? {} : { notice }),
  ...(driver === undefined ? {} : { driver: ProviderDriverKind.make(driver) }),
});

it.effect("checks the runtime before a session that is not live", () =>
  Effect.gen(function* () {
    const { calls, extraPaths, sessions } = readyCalls();
    yield* prepareRuntimeSession(prepareInput(yield* sessions, calls, false));
    assert.deepEqual(calls, ["ensureReady"]);
    assert.deepEqual(extraPaths, [undefined]);
  }),
);

it.effect("checks a custom instance home is shared with the runtime", () =>
  Effect.gen(function* () {
    const { calls, extraPaths, defaultHomes, sessions } = readyCalls();
    const instanceHome = { label: "claudeHome" as const, hostPath: "/Users/me/.claude-work" };
    yield* prepareRuntimeSession(
      prepareInput(
        yield* sessions,
        calls,
        false,
        undefined,
        { ...target, instanceHome },
        "claudeAgent",
      ),
    );
    assert.deepEqual(extraPaths, [[instanceHome]]);
    assert.deepEqual(defaultHomes, [undefined]);
  }),
);

const recordingNotice = Effect.gen(function* () {
  const written: Array<ReadonlyArray<OrchestrationV2DomainEvent>> = [];
  const notice = {
    eventSink: {
      writeIfRunCurrent: (write: { readonly events: ReadonlyArray<OrchestrationV2DomainEvent> }) =>
        Effect.sync(() => void written.push(write.events)),
    },
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    run: { id: "run-1", threadId: "thread-1", providerInstanceId: claudeInstance },
    attempt: { id: "attempt-1" },
    rootNode: { id: "node-1" },
    providerThreadId: "provider-thread-1",
  } as unknown as RuntimeStartNotice;
  return { written, notice };
});

it.effect("warns, and still starts, when the runtime cannot see the default Codex home", () =>
  Effect.gen(function* () {
    const { written, notice } = yield* recordingNotice;
    const { calls, defaultHomes, sessions } = readyCalls({
      ready: {
        runtimeId,
        runtime,
        source: "chosen",
        projectRoot,
        runtimeProjectRoot: projectRoot,
        pathCheck: {
          problems: [],
          checkedCount: 3,
          unsharedHomes: [
            {
              label: "codexHome",
              hostPath: "/Users/me/.codex",
              runtimePath: "~/.codex",
              problem: "missing",
            },
          ],
        },
      },
    });
    yield* prepareRuntimeSession(
      prepareInput(yield* sessions, calls, false, notice, target, "codex"),
    );
    assert.deepEqual(defaultHomes, ["codexHome"]);
    const payloads = written.flat().map((event) => (event as { payload: object }).payload);
    assert.equal(payloads.length, 2);
    assert.deepInclude(payloads[1]!, {
      type: "system_notice",
      message: `~/.codex isn't shared with ${runtime.displayName}, so Codex there can't resume earlier conversations or show their history.`,
      level: "warning",
    });
  }).pipe(Effect.provide(idAllocatorLayer)),
);

it.effect("asks for the default Claude home and writes no warning when it is shared", () =>
  Effect.gen(function* () {
    const { written, notice } = yield* recordingNotice;
    const { calls, defaultHomes, sessions } = readyCalls();
    yield* prepareRuntimeSession(
      prepareInput(yield* sessions, calls, false, notice, target, "claudeAgent"),
    );
    assert.deepEqual(defaultHomes, ["claudeHome"]);
    assert.isFalse(
      written
        .flat()
        .some((event) => (event as { payload: { level?: string } }).payload.level === "warning"),
    );
  }).pipe(Effect.provide(idAllocatorLayer)),
);

it.effect("writes one starting notice through writeIfRunCurrent", () =>
  Effect.gen(function* () {
    const { calls, sessions } = readyCalls();
    const { written, notice } = yield* recordingNotice;

    yield* prepareRuntimeSession(prepareInput(yield* sessions, calls, false, notice));

    assert.equal(written.length, 1);
    const [event] = written[0]!;
    assert.deepInclude((event as { payload: object }).payload, {
      type: "system_notice",
      title: "Starting runtime",
      message: `Starting ${runtime.displayName}…`,
      level: "info",
      status: "completed",
    });
  }).pipe(Effect.provide(idAllocatorLayer)),
);

it.effect("skips the runtime check for a live session recorded under the same key", () =>
  Effect.gen(function* () {
    const { calls, sessions } = readyCalls();
    const ready = yield* sessions;
    yield* prepareRuntimeSession(prepareInput(ready, calls, false));
    calls.length = 0;
    yield* prepareRuntimeSession(prepareInput(ready, calls, true));
    assert.deepEqual(calls, []);
  }),
);

it.effect("releases a live session recorded under another key before checking", () =>
  Effect.gen(function* () {
    const { calls, sessions } = readyCalls();
    const ready = yield* sessions;
    ready.recordSessionKey(providerSessionId, "host");
    yield* prepareRuntimeSession(prepareInput(ready, calls, true));
    assert.deepEqual(calls, ["release", "ensureReady"]);
  }),
);

const busyProviderSessions = (released: Array<unknown>, otherThreads: ReadonlyArray<ThreadId>) => ({
  isLive: () => Effect.succeed(true),
  otherWorkingThreads: () => Effect.succeed(otherThreads),
  releaseUnlessBusy: (input: {
    readonly keepIf?: Effect.Effect<boolean>;
    readonly ownProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly throughRunOrdinal: number;
  }) =>
    Effect.gen(function* () {
      const keep = input.keepIf === undefined ? false : yield* input.keepIf;
      if (!keep) {
        released.push({
          ownProviderThreadIds: input.ownProviderThreadIds,
          throughRunOrdinal: input.throughRunOrdinal,
        });
      }
      return !keep;
    }),
});

it.effect("hands the thread's own provider thread and run ordinal to the release", () =>
  Effect.gen(function* () {
    const { calls, sessions } = readyCalls();
    const ready = yield* sessions;
    ready.recordSessionKey(providerSessionId, "host");
    const released: Array<unknown> = [];
    yield* prepareRuntimeSession({
      ...prepareInput(ready, calls, true),
      providerSessions: busyProviderSessions(released, []),
    });
    assert.deepEqual(released, [
      {
        ownProviderThreadIds: [ProviderThreadId.make("provider-thread-1")],
        throughRunOrdinal: 1,
      },
    ]);
    assert.deepEqual(calls, ["ensureReady"]);
  }),
);

it.effect("refuses to release a session another thread is working on", () =>
  Effect.gen(function* () {
    const { calls, sessions } = readyCalls();
    const ready = yield* sessions;
    ready.recordSessionKey(providerSessionId, "host");
    const released: Array<unknown> = [];
    const error = yield* prepareRuntimeSession({
      ...prepareInput(ready, calls, true),
      providerSessions: busyProviderSessions(released, [ThreadId.make("thread-2")]),
    }).pipe(Effect.flip);
    assert.equal((error as { code?: string }).code, "t3_runtime_exec_failed");
    assert.include(error.message, "another thread is still using the agent session");
    assert.deepEqual(released, []);
    assert.deepEqual(calls, []);
    assert.equal(ready.sessionKey(providerSessionId), "host");
  }),
);

it.effect("passes a runtime failure through with its code", () =>
  Effect.gen(function* () {
    const { calls, sessions } = readyCalls({ fail: true });
    const error = yield* prepareRuntimeSession(prepareInput(yield* sessions, calls, false)).pipe(
      Effect.flip,
    );
    assert.equal((error as { code?: string }).code, "t3_runtime_exec_failed");
  }),
);

it("titles each runtime failure code", () => {
  assert.equal(runtimeFailureTitle("t3_runtime_start_failed"), "Runtime didn't start");
  assert.equal(runtimeFailureTitle("t3_runtime_other"), "Runtime problem");
});

const hostShared = IdAllocator.derive.providerSession({
  providerInstanceId: ProviderInstanceId.make("codex"),
});
const runtimeShared = IdAllocator.derive.providerSession({
  providerInstanceId: ProviderInstanceId.make("codex"),
  runtime: { runtimeId, projectRoot },
});

it.effect("moves a thread to the session of its current Run in, in either direction", () =>
  Effect.gen(function* () {
    const codex = ProviderInstanceId.make("codex");
    assert.equal(
      yield* keepProviderSessionId(hostShared, Effect.succeed(runtimeShared), codex),
      runtimeShared,
    );
    assert.equal(
      yield* keepProviderSessionId(runtimeShared, Effect.succeed(hostShared), codex),
      hostShared,
    );
  }),
);

it.effect("keeps a per-thread id without computing a fresh one, and fills a missing one", () =>
  Effect.gen(function* () {
    const codex = ProviderInstanceId.make("codex");
    const perThread = ProviderSessionId.make("session-per-thread");
    assert.equal(
      yield* keepProviderSessionId(perThread, Effect.die("must not compute a fresh id"), codex),
      perThread,
    );
    assert.equal(
      yield* keepProviderSessionId(null, Effect.succeed(runtimeShared), codex),
      runtimeShared,
    );
  }),
);

it("points the MCP endpoint at the runtime's host address", () => {
  const session = {
    endpoint: "http://127.0.0.1:3773/mcp",
    authorizationHeader: "Bearer token",
  } as McpProviderSessionConfig;
  const viaDocker = withRuntimeMcpEndpoint(session, {
    runtime: { ...target, runtime: { ...runtime, hostAddress: "host.docker.internal" } },
  });
  assert.equal(viaDocker?.endpoint, "http://host.docker.internal:3773/mcp");
  assert.equal(viaDocker?.authorizationHeader, "Bearer token");
  assert.strictEqual(withRuntimeMcpEndpoint(session, {}), session);
});

const gatewaySession = {
  endpoint: "http://127.0.0.1:3773/mcp",
  authorizationHeader: "Bearer token",
  tools: {
    fingerprint: "fingerprint-1",
    servers: [
      {
        name: "github",
        transport: {
          type: "http",
          url: "http://127.0.0.1:3773/mcp/up/github",
          headers: [{ name: "Authorization", value: "Bearer token", sensitive: true }],
        },
      },
      { name: "remote", transport: { type: "http", url: "https://api.example.com/mcp" } },
      { name: "local", transport: { type: "stdio", command: "node", args: ["server.js"] } },
    ],
  },
} as unknown as McpProviderSessionConfig;

it("points gateway-routed MCP servers at the runtime's host address too", () => {
  const rewritten = withRuntimeMcpEndpoint(gatewaySession, {
    runtime: { ...target, runtime: { ...runtime, hostAddress: "host.docker.internal" } },
  });
  const [github, remote, local] = rewritten!.tools!.servers;
  assert.deepEqual(github, {
    name: "github",
    transport: {
      type: "http",
      url: "http://host.docker.internal:3773/mcp/up/github",
      headers: [{ name: "Authorization", value: "Bearer token", sensitive: true }],
    },
  });
  assert.deepEqual(remote, gatewaySession.tools!.servers[1]);
  assert.deepEqual(local, gatewaySession.tools!.servers[2]);
  assert.equal(rewritten!.tools!.fingerprint, "fingerprint-1");
  const { hostAddress: _, ...withoutHostAddress } = runtime;
  assert.strictEqual(
    withRuntimeMcpEndpoint(gatewaySession, {
      runtime: { ...target, runtime: withoutHostAddress },
    }),
    gatewaySession,
  );
});

it("derives the session id from the run-in, leaving a per-thread id alone", () => {
  const codex = ProviderInstanceId.make("codex");
  const perThread = ProviderSessionId.make("session-per-thread");
  assert.equal(
    providerSessionIdForRunIn(hostShared, codex, { runtimeId, projectRoot }),
    runtimeShared,
  );
  assert.equal(providerSessionIdForRunIn(runtimeShared, codex, undefined), hostShared);
  assert.equal(providerSessionIdForRunIn(perThread, codex, { runtimeId, projectRoot }), perThread);
});

it.effect("warns that the runtime cannot reach T3 Code", () =>
  Effect.gen(function* () {
    const { written, notice } = yield* recordingNotice;
    const url = "http://host.docker.internal:3773/mcp";
    const { calls, sessions } = readyCalls({
      ready: {
        runtimeId,
        runtime,
        source: "chosen",
        projectRoot,
        runtimeProjectRoot: projectRoot,
        pathCheck: { problems: [], checkedCount: 3, mcpUnreachable: { url } },
      },
    });
    yield* prepareRuntimeSession(
      prepareInput(yield* sessions, calls, false, notice, target, "claudeAgent"),
    );
    const payloads = written.flat().map((event) => (event as { payload: object }).payload);
    assert.deepInclude(payloads.at(-1)!, {
      type: "system_notice",
      title: "Runtime can't reach T3 Code",
      message: formatMcpUnreachableWarning(runtime.displayName, url),
      level: "warning",
    });
  }).pipe(Effect.provide(idAllocatorLayer)),
);

it.effect("records the runtime a thread's agent runs in, and forgets it on the host", () =>
  Effect.gen(function* () {
    const { calls, sessions } = readyCalls();
    const ready = yield* sessions;
    const threadId = ThreadId.make("thread-1");
    yield* prepareRuntimeSession(prepareInput(ready, calls, false));
    assert.deepEqual(ready.threadRuntime(threadId), target);
    yield* prepareRuntimeSession({
      ...prepareInput(ready, calls, false),
      providerSessionId: ProviderSessionId.make("session-host"),
      policy: {},
    });
    assert.isUndefined(ready.threadRuntime(threadId));
  }),
);

it.effect("knows whether the runtime sees the default Claude home", () =>
  Effect.gen(function* () {
    const unsharedClaudeHome = {
      runtimeId,
      runtime,
      source: "chosen" as const,
      projectRoot,
      runtimeProjectRoot: projectRoot,
      pathCheck: {
        problems: [],
        checkedCount: 3,
        unsharedHomes: [
          {
            label: "claudeHome" as const,
            hostPath: "/Users/me/.claude",
            runtimePath: "~/.claude",
            problem: "missing" as const,
          },
        ],
      },
    };
    const unshared = readyCalls({ ready: unsharedClaudeHome });
    const unsharedSessions = yield* unshared.sessions;
    assert.isFalse(unsharedSessions.sharesProviderHome(target, "claudeHome"));
    yield* prepareRuntimeSession(
      prepareInput(unsharedSessions, unshared.calls, false, undefined, target, "claudeAgent"),
    );
    assert.isFalse(unsharedSessions.sharesProviderHome(target, "claudeHome"));

    const shared = readyCalls();
    const sharedSessions = yield* shared.sessions;
    yield* prepareRuntimeSession(
      prepareInput(sharedSessions, shared.calls, false, undefined, target, "claudeAgent"),
    );
    assert.isTrue(sharedSessions.sharesProviderHome(target, "claudeHome"));

    const instanceHome = { label: "claudeHome" as const, hostPath: "/Users/me/.claude-work" };
    assert.isTrue(unsharedSessions.sharesProviderHome({ ...target, instanceHome }, "claudeHome"));
  }),
);

it("maps an agent's runtime path back to the host", () => {
  const mapped: ProjectRuntimeTarget = {
    ...target,
    runtime: {
      ...runtime,
      pathMap: [{ hostPath: "/Users/me/w/app", runtimePath: "/workspaces/app" }],
    },
  };
  assert.equal(hostPathFromRuntime("/workspaces/app/src/a.ts", mapped), "/Users/me/w/app/src/a.ts");
  assert.equal(hostPathFromRuntime("/elsewhere/a.ts", mapped), "/elsewhere/a.ts");
  assert.isUndefined(hostPathFromRuntime(undefined, mapped));
  assert.equal(hostPathFromRuntime("/workspaces/app/a.ts", undefined), "/workspaces/app/a.ts");
});

it.effect("hands launches and stops to the cleanup service and forwards the marker flag", () =>
  Effect.gen(function* () {
    const remembered: Array<string> = [];
    const stopped: Array<number> = [];
    const reported: Array<boolean> = [];
    const sessions = yield* sessionsWith({
      runtimeService: {
        reportExecExit: (input) => Effect.sync(() => void reported.push(input.markerSeen)),
      },
      cleanup: RuntimeExecCleanup.of({
        remember: (launch) => {
          remembered.push(launch.execId);
          return () => {};
        },
        stopInside: (input) => Effect.sync(() => void stopped.push(input.marker.pid)),
      }),
    });
    sessions.rememberExec({
      projectId,
      runtimeId,
      projectRoot,
      execId: "exec-1",
      mode: "session",
    });
    yield* sessions.stopInside({
      runtime,
      projectRoot,
      marker: { pid: 42, pgid: 42, execId: "exec-1" },
    });
    yield* sessions.reportExecExit({ projectId, code: 125, stderr: "", markerSeen: false });
    assert.deepEqual(remembered, ["exec-1"]);
    assert.deepEqual(stopped, [42]);
    assert.deepEqual(reported, [false]);
  }),
);

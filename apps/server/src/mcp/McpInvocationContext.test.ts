import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  McpCapabilityUnavailableError,
  PreviewAutomationUnavailableError,
} from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "./McpInvocationContext.ts";

it.effect("reports other missing capabilities with the neutral error", () => {
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"]),
    issuedAt: 1,
  };

  return Effect.gen(function* () {
    const error = yield* McpInvocationContext.requireMcpCapability("pull-requests").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.flip,
    );

    expect(error).toBeInstanceOf(McpCapabilityUnavailableError);
    expect(error).toMatchObject({
      capability: "pull-requests",
      threadId: invocation.thread?.threadId,
    });

    const scope = yield* McpInvocationContext.requireMcpCapability("preview").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    );
    expect(scope).toBe(invocation);
  });
});

it.effect("refuses thread-owned capabilities to a caller signed in from outside a thread", () => {
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Claude Code", access: "auto" },
    capabilities: new Set(["preview", "orchestration"]),
    issuedAt: 1,
  };

  return Effect.gen(function* () {
    const error = yield* McpInvocationContext.requireThreadMcpCapability("preview").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.flip,
    );
    expect(error).toBeInstanceOf(PreviewAutomationUnavailableError);
    expect(error).toMatchObject({ capability: "preview", environmentId: "environment-1" });
    expect(error.threadId).toBeUndefined();
  });
});

it("acts at an administrator's ceiling for a client approved above it", () => {
  const scope = (
    access: McpInvocationContext.McpClientCaller["access"],
    narrowedTo?: McpInvocationContext.ClientModes,
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Claude Code", access, narrowedTo },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  });
  const modes = (invocation: McpInvocationContext.McpInvocationScope, ceiling?: "auto") =>
    McpInvocationContext.clientModeCeiling(
      McpInvocationContext.withRuntimeModeCeiling(invocation, ceiling).client,
    );

  expect(modes(scope("full-access"), "auto")).toEqual({
    runtimeMode: "auto",
    interactionMode: "default",
  });
  // A narrower request and the approved mode still win below the ceiling.
  expect(
    modes(
      scope("full-access", { runtimeMode: "approval-required", interactionMode: "plan" }),
      "auto",
    ),
  ).toEqual({ runtimeMode: "approval-required", interactionMode: "plan" });
  expect(modes(scope("auto-accept-edits"), "auto").runtimeMode).toBe("auto-accept-edits");
  expect(modes(scope("full-access")).runtimeMode).toBe("full-access");
  // The scope says what the ceiling is, for a thread caller too.
  expect(
    McpInvocationContext.withRuntimeModeCeiling(scope("full-access"), "auto").runtimeModeCeiling,
  ).toBe("auto");
  expect(
    McpInvocationContext.withRuntimeModeCeiling(
      { ...scope("full-access"), client: undefined },
      "auto",
    ).runtimeModeCeiling,
  ).toBe("auto");
});

it("maps caller paths with the scope's runtime path map and leaves them alone without one", () => {
  const base: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: undefined,
    client: undefined,
    capabilities: new Set(),
    issuedAt: 1,
  };
  const mapped = { ...base, runtimePathMap: [{ hostPath: "/Users/me/app", runtimePath: "/work" }] };

  expect(McpInvocationContext.hostPathFromCaller(mapped, "/work/src/a.ts")).toBe(
    "/Users/me/app/src/a.ts",
  );
  expect(McpInvocationContext.callerPathFromHost(mapped, "/Users/me/app/src/a.ts")).toBe(
    "/work/src/a.ts",
  );
  expect(McpInvocationContext.hostPathFromCaller(mapped, "/elsewhere/a.ts")).toBe(
    "/elsewhere/a.ts",
  );
  expect(McpInvocationContext.hostPathFromCaller(base, "/work/src/a.ts")).toBe("/work/src/a.ts");
  expect(McpInvocationContext.callerPathFromHost(base, "/Users/me/app/a.ts")).toBe(
    "/Users/me/app/a.ts",
  );
});

it.effect(
  "hiddenUnlessRuntimeThread shows only to a non-subagent thread where runtimes exist",
  () => {
    const thread = {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    };
    const scopeWith = (
      overrides: Partial<McpInvocationContext.McpInvocationScope>,
    ): McpInvocationContext.McpInvocationScope => ({
      environmentId: EnvironmentId.make("environment-1"),
      requestNamespace: "provider-session-1",
      thread,
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
      ...overrides,
    });
    const visibleTo = (scope: McpInvocationContext.McpInvocationScope) =>
      Effect.sync(() => McpInvocationContext.hiddenUnlessRuntimeThread()).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      );

    return Effect.gen(function* () {
      expect(yield* visibleTo(scopeWith({}))).toBe(true);
      expect(yield* visibleTo(scopeWith({ runtimes: true }))).toBe(true);
      expect(yield* visibleTo(scopeWith({ thread: undefined }))).toBe(false);
      expect(yield* visibleTo(scopeWith({ thread: { ...thread, subagent: true } }))).toBe(false);
      expect(yield* visibleTo(scopeWith({ runtimes: false }))).toBe(false);
    });
  },
);

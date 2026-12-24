import { expect, it } from "@effect/vitest";
<<<<<<< HEAD
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
=======
import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
>>>>>>> refs/upstream-tags/v0.1.18-nightly.20261224.6733^{commit}

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ThreadHandlers from "./handlers.ts";
import { normalizeAnswerKeys, queueEntry } from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

it.effect("an agent's fork takes the calling thread's runIn, never the source's", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:fork");
    const shell = (id: string, extra: Partial<OrchestrationV2ThreadShell>) =>
      ({
        id: ThreadId.make(id),
        projectId,
        runtimeMode: "full-access",
        interactionMode: "default",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        archivedAt: null,
        deletedAt: null,
        ...extra,
      }) as unknown as OrchestrationV2ThreadShell;
    const caller = shell("thread:container", {});
    const source = shell("thread:host-source", { runIn: "host" });
    const dispatched: Array<unknown> = [];
    const dependencies = Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment"),
        requestNamespace: "thread:container",
        client: undefined,
        thread: {
          threadId: caller.id,
          providerSessionId: "provider-session-caller",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
        issuedAt: 0,
        capabilities: new Set(["orchestration" as const]),
      }),
      Layer.succeed(ThreadManagement.ThreadManagementService, {
        getThreadShell: (threadId: ThreadId) =>
          Effect.succeed(threadId === caller.id ? caller : threadId === source.id ? source : null),
        getProjectThreadRecords: () =>
          Effect.succeed({ thread: source } as unknown as OrchestrationV2ThreadProjection),
        dispatch: (command: unknown) => {
          dispatched.push(command);
          return Effect.succeed({ sequence: 1 });
        },
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
    );
    const toolkit = yield* ThreadToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    yield* toolkit
      .handle("t3_thread_transfer", { action: "fork", threadId: source.id })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(dispatched[0]).toMatchObject({ type: "thread.fork", runIn: null });
  }).pipe(
    Effect.provide(
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size)),
      ),
    ),
  ),
);

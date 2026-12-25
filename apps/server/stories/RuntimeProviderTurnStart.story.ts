import { assert, describe, it } from "@effect/vitest";
import {
  PROJECT_RUNTIME_PATH_CHECK_FAILED_CODE,
  PROJECT_RUNTIME_START_NOT_APPROVED_CODE,
} from "@t3tools/contracts/projectRuntimes";
import { RuntimePathCheckError } from "@t3tools/contracts/projectRuntimeState";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

import { makeRuntime } from "../testkit/story/Runtime.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Provider turn startup in a project runtime", () => {
  const story = Story.make({
    name: "runtime-provider-turn-start",
    providers: { codex: { scriptOpenSession: true } },
  });

  it.effect("fails the run without a retry when the runtime cannot be reached", () => {
    const unreachable = new RuntimePathCheckError({
      runtimeId: "dev",
      displayName: "Devcontainer (dev)",
      projectName: "story",
      hostLabel: "Mac",
      problems: [
        {
          label: "project",
          hostPath: "/Users/me/w",
          runtimePath: "/Users/me/w",
          problem: "not-shared",
        },
      ],
    });
    const thread = Thread.ref("runtime-unreachable");
    return story(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Continue")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.fail(Provider.openSession, Provider.openSessionError(unreachable)),
      Story.runs(thread, ["failed"]),
      Story.projection(thread, ({ turnItems }) => {
        const error = turnItems.findLast((item) => item.type === "error");
        assert.equal(error?.status, "failed");
        assert.equal(error?.failure?.code, PROJECT_RUNTIME_PATH_CHECK_FAILED_CODE);
        assert.equal(error?.failure?.message, unreachable.message);
      }),
    );
  });

  it.effect("fails the turn until a person starts its runtime, then starts the runtime", () => {
    const runtime = makeRuntime({ runIn: "runtime", startedByPerson: false });
    const thread = Thread.ref("runtime-not-started");
    return story(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Continue")),
      Story.runs(thread, ["failed"]),
      Story.projection(thread, ({ turnItems }) => {
        const error = turnItems.findLast((item) => item.type === "error");
        assert.equal(error?.status, "failed");
        assert.equal(error?.title, "Runtime is stopped");
        assert.equal(error?.failure?.code, PROJECT_RUNTIME_START_NOT_APPROVED_CODE);
        assert.include(
          error?.failure?.message,
          `${runtime.target.runtime.displayName} is stopped. T3 Code starts a runtime on its own only after a person starts it`,
        );
      }),

      runtime.personStarts(thread),
      Story.when(Thread.send(thread, "Continue")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(thread, /Continue$/),
      Story.events(thread, () => assert.equal(runtime.starts(), 1)),
    ).pipe(runtime.provide);
  });

  it.effect("opens a derived shared session id under the runtime the thread now runs in", () => {
    const runtime = makeRuntime({ runIn: "runtime", startedByPerson: true });
    const instanceId = ProviderInstanceId.make("codex");
    const hostShared = IdAllocator.derive.providerSession({ providerInstanceId: instanceId });
    const runtimeShared = IdAllocator.derive.providerSession({
      providerInstanceId: instanceId,
      runtime: { runtimeId: runtime.target.runtimeId, projectRoot: runtime.target.projectRoot },
    });
    const thread = Thread.ref("runtime-shared-session");
    return story(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Continue")),
      Story.call(Provider.openSession, { threadId: thread, providerSessionId: runtimeShared }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(thread, "Continue"),
      Story.events(thread, (events) => {
        assert.notEqual(runtimeShared, hostShared);
        const runCreated = events.findIndex((event) => event.type === "run.created");
        const sessionIds = (from: number, to?: number) =>
          events
            .slice(from, to)
            .flatMap((event) =>
              event.type === "provider-thread.updated" ? [event.payload.providerSessionId] : [],
            );
        assert.deepEqual(sessionIds(0, runCreated), [hostShared]);
        const writtenByTurnStart = sessionIds(runCreated);
        assert.isNotEmpty(writtenByTurnStart);
        for (const providerSessionId of writtenByTurnStart) {
          assert.equal(providerSessionId, runtimeShared);
        }
      }),
    ).pipe(runtime.provide);
  });
});

import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Duration from "effect/Duration";

import { makeRuntime } from "../testkit/story/Runtime.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Checkpoint Rollback in a project runtime", () => {
  const story = Story.make({
    name: "runtime-checkpoint-rollback",
    providers: { codex: { scriptOpenSession: true } },
  });

  it.effect("fails a rollback until a person starts the project's runtime, then starts it", () => {
    const runtime = makeRuntime({ runIn: "host", startedByPerson: false });
    const runtimeSession = IdAllocator.derive.providerSession({
      providerInstanceId: ProviderInstanceId.make("codex"),
      runtime: { runtimeId: runtime.target.runtimeId, projectRoot: runtime.target.projectRoot },
    });
    const t1 = Thread.ref("rollback-runtime");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "turn 1")),
      Story.call(Provider.openSession, { threadId: t1 }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(t1, "turn 1"),
      Story.emit(Provider.turnCompleted(t1)),

      runtime.switchRunIn(t1),
      Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
      ...[100, 200, 400, 800].map((retryDelay) => Story.advance(Duration.millis(retryDelay))),
      Story.projection(t1, ({ thread }) => {
        assert.include(
          thread.rollbackFailure?.message,
          `${runtime.target.runtime.displayName} is stopped. T3 Code starts a runtime on its own only after a person starts it`,
        );
      }),
      Story.effectFailed("provider-thread.rollback"),
      Story.runs(t1, ["completed"]),

      runtime.personStarts(t1),
      Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
      Story.call(Provider.openSession, { threadId: t1, providerSessionId: runtimeSession }),
      Story.succeed(Provider.openSession),
      Story.call(Provider.rollbackThread, { threadId: t1 }),
      Story.succeed(Provider.rollbackThread),
      Story.runs(t1, ["rolled_back"]),
      Story.events(t1, () => assert.equal(runtime.starts(), 1)),
    ).pipe(runtime.provide);
  });
});

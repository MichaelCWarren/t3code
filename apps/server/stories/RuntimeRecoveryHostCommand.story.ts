import { assert, describe, it } from "@effect/vitest";
import { type ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { StepFailed } from "../testkit/story/Report.ts";
import { Story, Thread } from "../testkit/story/Story.ts";
import { type CommandBuilder, projectionOf } from "../testkit/story/ThreadCommands.ts";

/** An agent's host command starts on the thread's current run, as HostCommands records it. */
const hostCommandRuns = (thread: ThreadId, turnItemId: TurnItemId): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `host command ${turnItemId} runs`,
  threadId: thread,
  build: Effect.fn("Story.hostCommandRuns")(function* (ctx, tid) {
    const run = (yield* projectionOf(ctx.orchestrator, tid)).runs.at(-1);
    if (run?.rootNodeId == null) return yield* new StepFailed({ message: `${tid} has no run` });
    return {
      type: "host_command.record",
      commandId: ctx.nextCommandId("host-command"),
      threadId: tid,
      runId: run.id,
      nodeId: run.rootNodeId,
      turnItemId,
      commandName: "gh",
      label: "Check GitHub sign-in",
      args: ["auth", "status"],
      cwd: "/story",
      hostCommandStatus: "running",
    };
  }),
});

describe("Spec: Provider Runtime Recovery of host commands", () => {
  const story = Story.make({
    name: "runtime-recovery-host-command",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect("cancels a running host command card on process loss", () => {
    const t1 = Thread.ref("recovery-host-command");
    const hostCommand = TurnItemId.make("turn-item:host-command:recovery");
    return story(
      Story.runningTurn(t1, "check sign-in"),
      Story.when(hostCommandRuns(t1, hostCommand)),

      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled"]),
      Story.projection(t1, ({ turnItems }) => {
        const card = turnItems.find((item) => item.id === hostCommand);
        assert.equal(card?.type, "host_command");
        assert.equal(card?.status, "cancelled");
        assert.equal(card?.type === "host_command" ? card.hostCommandStatus : null, "cancelled");
      }),
    );
  });
});

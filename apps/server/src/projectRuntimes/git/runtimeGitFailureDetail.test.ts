import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import { RuntimeMissingError } from "@t3tools/contracts/projectRuntimeState";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../../config.ts";
import { makeGitVcsDriverCore } from "../../vcs/GitVcsDriverCore.ts";
import { RuntimeGitUnavailableError, runtimeGitFailureDetail } from "./RuntimeGitRouter.ts";

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-runtime-detail-test-" }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const unavailable = new RuntimeGitUnavailableError({
  runtimeId: "dev",
  runtimeName: "Devcontainer (dev)",
  projectRoot: "/repo",
  reason: "stopped",
});

const spawnFailure = PlatformError.systemError({
  _tag: "Unknown",
  module: "ChildProcess",
  method: "spawn",
  description: unavailable.message,
  cause: unavailable,
});

describe("runtimeGitFailureDetail", () => {
  it("returns the runtime's message from a nested cause chain", () => {
    assert.equal(runtimeGitFailureDetail(spawnFailure), unavailable.message);
    assert.equal(runtimeGitFailureDetail({ cause: { cause: unavailable } }), unavailable.message);
  });

  it("returns the message of a missing runtime in the cause chain", () => {
    const missing = new RuntimeMissingError({
      projectId: ProjectId.make("project-a"),
      runtimeId: "dev",
      from: "t3.json",
      reason: "not-configured",
    });
    assert.equal(runtimeGitFailureDetail({ cause: { cause: missing } }), missing.message);
  });

  it("returns undefined when no runtime error is in the chain", () => {
    assert.isUndefined(runtimeGitFailureDetail(new Error("plain")));
    assert.isUndefined(runtimeGitFailureDetail(undefined));
  });
});

it.effect("reports a runtime spawn failure as the runtime's message with no git reason", () =>
  Effect.gen(function* () {
    const spawner = ChildProcessSpawner.make(() => Effect.fail(spawnFailure));
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const error = yield* driver
      .execute({ operation: "test.runtimeDetail", cwd: "/repo", args: ["status"] })
      .pipe(Effect.flip);
    assert.instanceOf(error, GitCommandError);
    assert.equal(error.detail, unavailable.message);
    assert.isUndefined(error.reason);
  }).pipe(Effect.provide(layer)),
);

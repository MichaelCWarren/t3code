import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectionStoreTestkit from "../orchestration-v2/ProjectionStore.testkit.ts";
import { RuntimePortForwardError } from "../projectRuntimes/RuntimePortRelay.ts";
import * as RuntimeServiceTestkit from "../projectRuntimes/RuntimeService.testkit.ts";
import * as PreviewPortForward from "./PreviewPortForward.ts";

const threadId = ThreadId.make("thread-forward");
const projectP = ProjectId.make("project-p");

const scenario = (options: {
  readonly forwardFails?: boolean;
  readonly threadLookupFails?: boolean;
  readonly hostThread?: boolean;
}) => {
  const forwarded: Array<{ projectId: ProjectId; port: number }> = [];
  const layer = PreviewPortForward.layer.pipe(
    Layer.provideMerge(
      RuntimeServiceTestkit.layerTestWith({
        forwardPort: (input) =>
          options.forwardFails
            ? Effect.fail(
                new RuntimePortForwardError({
                  port: input.port,
                  runtimeDisplayName: "x",
                  reason: "port-in-use",
                }),
              )
            : Effect.sync(() => void forwarded.push(input)),
      }),
    ),
    Layer.provideMerge(ProjectionStoreTestkit.layerMemory),
  );
  return {
    forwarded,
    ensure: (url: string) =>
      Effect.gen(function* () {
        yield* ProjectionStoreTestkit.createThread({
          threadId,
          projectId: projectP,
          ...(options.hostThread === true ? { runIn: "host" as const } : {}),
        }).pipe(Effect.orDie);
        if (options.threadLookupFails) {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DROP TABLE orchestration_v2_projection_threads`.pipe(Effect.orDie);
        }
        const service = yield* PreviewPortForward.PreviewPortForward;
        return yield* service.ensure({ threadId, url });
      }).pipe(Effect.provide(layer)),
  };
};

it.effect.each(["https://example.com:5173/", "http://localhost/"])(
  "skips %s without any lookup",
  (url) => {
    const layer = PreviewPortForward.layer.pipe(
      Layer.provideMerge(
        RuntimeServiceTestkit.layerTestWith({ forwardPort: () => Effect.die("must not be read") }),
      ),
      Layer.provideMerge(ProjectionStoreTestkit.layerMemory),
    );
    return Effect.gen(function* () {
      yield* ProjectionStoreTestkit.createThread({ threadId, projectId: projectP });
      const service = yield* PreviewPortForward.PreviewPortForward;
      yield* service.ensure({ threadId, url });
    }).pipe(Effect.provide(layer));
  },
);

it.effect("forwards nothing when the thread lookup fails", () => {
  const { ensure, forwarded } = scenario({ threadLookupFails: true });
  return Effect.gen(function* () {
    yield* ensure("http://localhost:5173/");
    assert.deepEqual(forwarded, []);
  });
});

it.effect("forwards nothing for a host thread", () => {
  const { ensure, forwarded } = scenario({ hostThread: true });
  return Effect.gen(function* () {
    yield* ensure("http://localhost:5173/");
    assert.deepEqual(forwarded, []);
  });
});

it.effect.each(["localhost", "127.0.0.1", "[::1]"])(
  "forwards the thread's runtime port for %s",
  (host) => {
    const { ensure, forwarded } = scenario({});
    return Effect.gen(function* () {
      yield* ensure(`http://${host}:5173/`);
      assert.deepEqual(forwarded, [{ projectId: projectP, port: 5173 }]);
    });
  },
);

it.effect("maps a taken port to an in-use error naming the port", () => {
  const { ensure } = scenario({ forwardFails: true });
  return Effect.gen(function* () {
    const error = yield* ensure("http://localhost:5173/").pipe(Effect.flip);
    assert.equal(error._tag, "PreviewPortForwardError");
    assert.equal(error.port, 5173);
    assert.equal(error.reason, "in-use");
    assert.include(error.message, "5173");
  });
});

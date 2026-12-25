import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { RUN_IN_HOST } from "@t3tools/contracts/projectRuntimes";
import { isLoopbackHost } from "@t3tools/shared/preview";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { RuntimeService } from "../projectRuntimes/RuntimeService.ts";

export class PreviewPortForwardError extends Schema.TaggedError<PreviewPortForwardError>()(
  "PreviewPortForwardError",
  {
    port: Schema.Number,
    reason: Schema.Literals(["in-use", "failed"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.reason === "in-use"
      ? `Port ${this.port} is already used by another program on the T3 Code host, so the project runtime's port ${this.port} can't be forwarded there.`
      : `Port ${this.port} could not be forwarded from the project runtime.`;
  }
}

export class PreviewPortForward extends Context.Service<
  PreviewPortForward,
  {
    /** Best-effort: forwards a loopback URL's port from the thread's running runtime before it loads. */
    readonly ensure: (input: {
      readonly threadId: ThreadId;
      readonly url: string;
    }) => Effect.Effect<void, PreviewPortForwardError>;
  }
>()("t3/preview/PreviewPortForward") {}

const make = Effect.gen(function* PreviewPortForwardMake() {
  const runtimes = yield* RuntimeService;
  const store = yield* ProjectionStoreV2;

  const ensure: PreviewPortForward["Service"]["ensure"] = Effect.fn("PreviewPortForward.ensure")(
    function* ({ threadId, url }) {
      const parsed = URL.canParse(url) ? new URL(url) : null;
      if (parsed === null || !isLoopbackHost(parsed.hostname) || parsed.port === "") return;
      const port = Number(parsed.port);
      const shell = yield* store.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.runIn === RUN_IN_HOST) return;
      const { projectId } = shell;
      yield* runtimes.forwardPort({ projectId, port }).pipe(
        Effect.mapError(
          (cause) =>
            new PreviewPortForwardError({
              port,
              reason: cause.reason === "port-in-use" ? "in-use" : "failed",
              cause,
            }),
        ),
      );
    },
  );

  return PreviewPortForward.of({ ensure });
});

export const layer = Layer.effect(PreviewPortForward, make);

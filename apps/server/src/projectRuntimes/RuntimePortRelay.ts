import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import type { ProjectRuntimeConfig } from "@t3tools/contracts/projectRuntimes";
import * as NetService from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Socket from "effect/socket/Socket";
import { ProcessRunner } from "../processRunner.ts";
import { runHostExec } from "./hostExec.ts";
import {
  buildRuntimeExec,
  reapInsideRuntime,
  runtimeFailureReason,
  type BuildRuntimeExecInput,
} from "./runtimeExec.ts";

const MAX_CONNECTIONS_PER_FORWARD = 64;
const PROBE_TIMEOUT_SECONDS = 10;
const PROBE_MAX_OUTPUT_BYTES = 65_536;
const RELAY_TOOLS = ["nc", "ncat", "netcat", "socat"] as const;

const PROBE_SCRIPT = [
  'for t in nc ncat netcat socat; do if command -v "$t" >/dev/null 2>&1; then echo "$t"; exit 0; fi; done',
  "echo none",
].join("\n");

// The port and tool arrive only as $2 and $1, never as script text. Each tool falls back to
// ::1 for servers that bind `localhost` there alone.
const RELAY_SCRIPT = [
  'case "$1" in',
  '  nc|ncat|netcat) "$1" 127.0.0.1 "$2" || exec "$1" ::1 "$2" ;;',
  '  socat) socat - "TCP:127.0.0.1:$2" || exec socat - "TCP6:[::1]:$2" ;;',
  "  *) exit 1 ;;",
  "esac",
].join("\n");

export class RuntimePortForwardError extends Schema.TaggedError<RuntimePortForwardError>()(
  "RuntimePortForwardError",
  {
    port: Schema.Number,
    runtimeDisplayName: Schema.String,
    reason: Schema.Literals(["port-in-use", "not-running", "no-relay-tool", "failed"]),
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const runtime = this.runtimeDisplayName;
    switch (this.reason) {
      case "port-in-use":
        return `Port ${this.port} on this computer is already in use, so T3 Code can't forward ${runtime}'s port ${this.port}. Stop what uses it, or move the server in ${runtime} to another port.`;
      case "not-running":
        return `${runtime} isn't running, so T3 Code can't forward its port ${this.port}.`;
      case "no-relay-tool":
        return `T3 Code can't forward ports from ${runtime}: it needs nc, ncat, netcat, or socat inside ${runtime}.`;
      case "failed":
        return `T3 Code couldn't forward ${runtime}'s port ${this.port}: ${this.detail ?? "unknown error"}.`;
    }
  }
}

export class RuntimePortRelay extends Context.Service<
  RuntimePortRelay,
  {
    readonly forward: (input: {
      readonly key: string;
      readonly runtime: ProjectRuntimeConfig;
      readonly projectRoot: string;
      readonly port: number;
      readonly isRunning: Effect.Effect<boolean>;
    }) => Effect.Effect<void, RuntimePortForwardError>;
    readonly closeRuntime: (key: string) => Effect.Effect<void>;
  }
>()("t3/projectRuntimes/RuntimePortRelay") {}

const bindErrorCode = (error: { readonly reason: { readonly cause?: unknown } }) => {
  const cause = error.reason.cause;
  return typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
};

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const runner = yield* ProcessRunner;
  const net = yield* NetService.NetService;
  const layerScope = yield* Effect.scope;
  const permit = yield* Semaphore.make(1);

  const forwards = new Map<number, { readonly key: string; readonly scope: Scope.Closeable }>();
  const tools = new Map<string, string>();

  const reap = (input: {
    readonly runtime: ProjectRuntimeConfig;
    readonly projectRoot: string;
    readonly execId: string;
  }) =>
    reapInsideRuntime({
      runtime: input.runtime,
      projectRoot: input.projectRoot,
      execIds: [input.execId],
      mode: "session",
    }).pipe(
      Effect.provideService(ProcessRunner, runner),
      Effect.ignore,
      Effect.forkIn(layerScope),
      Effect.asVoid,
    );

  const serveConnection = (input: {
    readonly runtime: ProjectRuntimeConfig;
    readonly projectRoot: string;
    readonly port: number;
    readonly tool: string;
  }) => {
    let active = 0;
    return Effect.fn("RuntimePortRelay.serveConnection")(
      function* (socket: Socket.Socket) {
        // Acquiring the socket ties it to this scope, so returning early closes it.
        const pull = yield* Socket.readerBytes(socket);
        const writer = yield* socket.writer;
        if (active >= MAX_CONNECTIONS_PER_FORWARD) return;
        active++;
        yield* Effect.addFinalizer(() => Effect.sync(() => active--));
        const exec = buildRuntimeExec({
          runtime: input.runtime,
          projectRoot: input.projectRoot,
          command: "sh",
          args: ["-c", RELAY_SCRIPT, "t3-relay", input.tool, String(input.port)],
          env: {},
          tty: false,
        });
        const handle = yield* spawner.spawn(
          ChildProcess.make(exec.command, exec.args, {
            stderr: "ignore",
            forceKillAfter: "1 second",
            ...(exec.clientEnv === undefined
              ? {}
              : { env: { ...exec.clientEnv }, extendEnv: true }),
          }),
        );
        // Killing the host client does not always stop the process inside the runtime.
        // shortcut: relays still running when the server shuts down are not reaped; reap them on
        // shutdown if users find stale relay processes in containers after restarts.
        yield* Effect.addFinalizer(() =>
          handle.isRunning.pipe(
            Effect.orElseSucceed(() => false),
            Effect.flatMap((running) =>
              running
                ? reap({
                    runtime: input.runtime,
                    projectRoot: input.projectRoot,
                    execId: exec.execId,
                  })
                : Effect.void,
            ),
          ),
        );
        // The preamble must reach `sh` before the socket's bytes.
        const toChild = Stream.concat(
          Stream.make(new TextEncoder().encode(exec.stdinPreamble ?? "")),
          Stream.fromEffectRepeat(pull).pipe(Stream.flattenArray),
        ).pipe(Stream.run(handle.stdin));
        const fromChild = handle.stdout.pipe(Stream.runForEach((chunk) => writer.write(chunk)));
        yield* Effect.raceFirst(toChild, fromChild);
      },
      Effect.scoped,
      (effect) => Effect.ignoreCause(effect),
    );
  };

  const pickTool = Effect.fn("RuntimePortRelay.pickTool")(function* (
    input: Parameters<RuntimePortRelay["Service"]["forward"]>[0],
    fail: (
      reason: RuntimePortForwardError["reason"],
      detail?: string,
      cause?: unknown,
    ) => RuntimePortForwardError,
  ) {
    const cached = tools.get(input.key);
    if (cached !== undefined) return cached;
    const exec = yield* Effect.try({
      try: () => probeExec(input),
      catch: (cause) => fail("failed", cause instanceof Error ? cause.message : undefined, cause),
    });
    const output = yield* runHostExec(runner, {
      command: exec.command,
      args: exec.args,
      ...(exec.stdinPreamble === undefined ? {} : { stdin: exec.stdinPreamble }),
      timeoutSeconds: PROBE_TIMEOUT_SECONDS,
      maxOutputBytes: PROBE_MAX_OUTPUT_BYTES,
      outputMode: "truncate",
    }).pipe(Effect.mapError((cause) => fail("failed", cause.message, cause)));
    if (output.timedOut) return yield* fail("failed", "timed out");
    if (output.code !== 0) {
      return yield* fail("failed", runtimeFailureReason(output.stderr) ?? "timed out");
    }
    const tool = output.stdout.trim().split("\n")[0] ?? "";
    if (tool !== "none" && !(RELAY_TOOLS as ReadonlyArray<string>).includes(tool)) {
      return yield* fail(
        "failed",
        runtimeFailureReason(output.stderr) ?? "unexpected probe output",
      );
    }
    tools.set(input.key, tool);
    return tool;
  });

  const probeExec = (input: {
    readonly runtime: ProjectRuntimeConfig;
    readonly projectRoot: string;
  }) =>
    buildRuntimeExec({
      runtime: input.runtime,
      projectRoot: input.projectRoot,
      command: "sh",
      args: ["-c", PROBE_SCRIPT],
      env: {},
      tty: false,
    } satisfies BuildRuntimeExecInput);

  const forward: RuntimePortRelay["Service"]["forward"] = Effect.fn("RuntimePortRelay.forward")(
    function* (input) {
      const { port } = input;
      const fail = (reason: RuntimePortForwardError["reason"], detail?: string, cause?: unknown) =>
        new RuntimePortForwardError({
          port,
          runtimeDisplayName: input.runtime.displayName,
          reason,
          ...(detail === undefined ? {} : { detail }),
          ...(cause === undefined ? {} : { cause }),
        });
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        return yield* fail("failed", "the port must be a whole number from 1 to 65535");
      }
      const existing = forwards.get(port);
      if (existing !== undefined) {
        if (existing.key === input.key) return;
        return yield* fail("port-in-use");
      }
      if (!(yield* input.isRunning)) return yield* fail("not-running");
      if (!(yield* net.isPortAvailableOnLoopback(port))) return yield* fail("port-in-use");

      const tool = yield* pickTool(input, fail);
      if (tool === "none") return yield* fail("no-relay-tool");

      // An interrupted forward must not leave a bound listener out of `forwards`, where nothing
      // closes it.
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const scope = yield* Scope.fork(layerScope);
          // shortcut: any local OS user can connect to a forwarded port, as with `dev forward`;
          // add a peer-credential or token check if T3 Code runs on shared multi-user hosts.
          const server = yield* NodeSocketServer.make({ port, host: "127.0.0.1" }).pipe(
            Scope.provide(scope),
            Effect.onError(() => Scope.close(scope, Exit.void)),
            Effect.mapError((error) =>
              bindErrorCode(error) === "EADDRINUSE"
                ? fail("port-in-use")
                : fail("failed", undefined, error),
            ),
          );
          yield* server
            .run(
              serveConnection({
                runtime: input.runtime,
                projectRoot: input.projectRoot,
                port,
                tool,
              }),
            )
            .pipe(Effect.forkIn(scope));
          forwards.set(port, { key: input.key, scope });
        }),
      );
    },
    permit.withPermits(1),
  );

  const closeRuntime: RuntimePortRelay["Service"]["closeRuntime"] = Effect.fn(
    "RuntimePortRelay.closeRuntime",
  )(function* (key) {
    tools.delete(key);
    for (const [port, entry] of forwards) {
      if (entry.key !== key) continue;
      forwards.delete(port);
      // Closing the scope also ends the connections it carries.
      yield* Scope.close(entry.scope, Exit.void);
    }
  }, permit.withPermits(1));

  return RuntimePortRelay.of({ forward, closeRuntime });
});

export const layer = Layer.effect(RuntimePortRelay, make);

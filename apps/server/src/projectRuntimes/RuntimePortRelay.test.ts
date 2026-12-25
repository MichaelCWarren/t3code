import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ProjectRuntimeConfig } from "@t3tools/contracts/projectRuntimes";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as NodeNet from "node:net";
import * as ProcessRunner from "../processRunner.ts";
import * as RuntimePortRelay from "./RuntimePortRelay.ts";

const onLinux = HostProcess.Platform.defaultValue() === "linux";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NetService.layer,
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
);

const KEY_A = "runtime\0/a";
const KEY_B = "runtime\0/b";

const fixture = (tools: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-port-relay-" }));
    const bin = path.join(dir, "bin");
    yield* fs.makeDirectory(bin, { recursive: true });
    yield* fs.symlink("/bin/sh", path.join(bin, "sh"));
    for (const [name, body] of Object.entries(tools)) {
      const file = path.join(bin, name);
      yield* fs.writeFileString(file, `#!/bin/sh\n${body}\n`);
      yield* fs.chmod(file, 0o755);
    }
    const runtime: ProjectRuntimeConfig = {
      displayName: "Test runtime",
      status: { args: ["true"], runningPattern: "running" },
      start: { args: ["true"] },
      exec: {
        args: [
          "sh",
          "-c",
          `echo "$@" | tr '\\n' ' ' >> ${dir}/launches; echo >> ${dir}/launches; export PATH=${bin}; exec "$@"`,
          "t3-test",
        ],
        cwd: "args",
      },
    };
    const launches = fs.readFileString(path.join(dir, "launches")).pipe(
      Effect.map((text) => text.split("\n").filter((line) => line !== "")),
      Effect.orElseSucceed(() => [] as Array<string>),
    );
    const relay = yield* RuntimePortRelay.RuntimePortRelay;
    const forward = (port: number, options?: { key?: string; running?: boolean }) =>
      relay.forward({
        key: options?.key ?? KEY_A,
        runtime,
        projectRoot: dir,
        port,
        isRunning: Effect.succeed(options?.running ?? true),
      });
    return { relay, forward, launches };
  });

const relayLayer = RuntimePortRelay.layer.pipe(Layer.provideMerge(testLayer));

const connect = (port: number) =>
  Effect.acquireRelease(
    Effect.callback<NodeNet.Socket>((resume) => {
      const socket = NodeNet.connect({ port, host: "127.0.0.1" }, () =>
        resume(Effect.succeed(socket)),
      );
      socket.once("error", (error) => resume(Effect.die(error)));
    }),
    (socket) => Effect.sync(() => socket.destroy()),
  );

// Listens at call time, so a reply that lands before the effect runs is not lost.
const nextData = (socket: NodeNet.Socket) => {
  const reply = new Promise<string>((resolve) => {
    socket.once("data", (data) => resolve(data.toString()));
  });
  return Effect.promise(() => reply);
};

const closed = (socket: NodeNet.Socket) => {
  const done = new Promise<void>((resolve) => {
    socket.once("close", () => resolve());
  });
  return Effect.promise(() => done);
};

const exchange = (port: number, text: string) =>
  Effect.gen(function* () {
    const socket = yield* connect(port);
    const reply = nextData(socket);
    socket.write(text);
    return yield* reply;
  }).pipe(Effect.scoped);

const failureReason = <A>(effect: Effect.Effect<A, RuntimePortRelay.RuntimePortForwardError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

const echoScript = (args: string) => `read line; echo "got:$line args:${args}"`;

describe("RuntimePortRelay", () => {
  it.live.skipIf(!onLinux)("pipes both ways with the preamble first", () =>
    Effect.gen(function* () {
      const netService = yield* NetService.NetService;
      const port = yield* netService.reserveLoopbackPort();
      const { forward } = yield* fixture({ nc: echoScript("$*") });
      yield* forward(port);
      assert.equal(yield* exchange(port, "hello\n"), `got:hello args:127.0.0.1 ${port}\n`);
    }).pipe(Effect.provide(relayLayer)),
  );

  it.live.skipIf(!onLinux)("falls back to socat and probes once per running runtime", () =>
    Effect.gen(function* () {
      const netService = yield* NetService.NetService;
      const port = yield* netService.reserveLoopbackPort();
      const other = yield* netService.reserveLoopbackPort();
      const { forward, launches } = yield* fixture({ socat: echoScript("$*") });
      yield* forward(port);
      const expected = `got:hello args:- TCP:127.0.0.1:${port}\n`;
      assert.equal(yield* exchange(port, "hello\n"), expected);
      assert.equal(yield* exchange(port, "hello\n"), expected);
      yield* forward(other);
      const probes = (yield* launches).filter((line) => line.includes("command -v"));
      assert.lengthOf(probes, 1);
    }).pipe(Effect.provide(relayLayer)),
  );

  it.live.skipIf(!onLinux)("reports no relay tool and caches the answer", () =>
    Effect.gen(function* () {
      const netService = yield* NetService.NetService;
      const port = yield* netService.reserveLoopbackPort();
      const { forward, launches } = yield* fixture({});
      assert.equal(yield* failureReason(forward(port)), "no-relay-tool");
      assert.equal(yield* failureReason(forward(port)), "no-relay-tool");
      assert.lengthOf(yield* launches, 1);
    }).pipe(Effect.provide(relayLayer)),
  );

  it.live.skipIf(!onLinux)("refuses a taken port and lets the same key forward again", () =>
    Effect.gen(function* () {
      const netService = yield* NetService.NetService;
      const { forward, launches } = yield* fixture({ nc: "exec /bin/cat" });

      const taken = yield* netService.reserveLoopbackPort();
      const blocker = NodeNet.createServer();
      yield* Effect.acquireRelease(
        Effect.callback<void>((resume) => {
          blocker.listen(taken, "127.0.0.1", () => resume(Effect.void));
        }),
        () => Effect.sync(() => void blocker.close()),
      );
      assert.equal(yield* failureReason(forward(taken)), "port-in-use");
      assert.lengthOf(yield* launches, 0);

      const port = yield* netService.reserveLoopbackPort();
      yield* forward(port, { key: KEY_A });
      assert.equal(yield* failureReason(forward(port, { key: KEY_B })), "port-in-use");
      yield* forward(port, { key: KEY_A });
    }).pipe(Effect.scoped, Effect.provide(relayLayer)),
  );

  it.live.skipIf(!onLinux)("refuses an invalid port or a stopped runtime before any exec", () =>
    Effect.gen(function* () {
      const netService = yield* NetService.NetService;
      const port = yield* netService.reserveLoopbackPort();
      const { forward, launches } = yield* fixture({ nc: "exec /bin/cat" });
      assert.equal(yield* failureReason(forward(port, { running: false })), "not-running");
      for (const invalid of [0, 70_000, 1.5]) {
        assert.equal(yield* failureReason(forward(invalid)), "failed");
      }
      assert.lengthOf(yield* launches, 0);
    }).pipe(Effect.provide(relayLayer)),
  );

  it.live.skipIf(!onLinux)("closeRuntime ends the listener, connections and tool cache", () =>
    Effect.gen(function* () {
      const netService = yield* NetService.NetService;
      const port = yield* netService.reserveLoopbackPort();
      const { relay, forward, launches } = yield* fixture({ nc: "exec /bin/cat" });
      yield* forward(port);
      const scope = yield* Scope.make();
      const socket = yield* connect(port).pipe(Scope.provide(scope));
      const echoed = nextData(socket);
      socket.write("ping");
      assert.equal(yield* echoed, "ping");

      const ended = closed(socket);
      yield* relay.closeRuntime(KEY_A);
      yield* ended;
      yield* Scope.close(scope, Exit.void);
      assert.isFalse(yield* netService.hasListenerOnHost(port, "127.0.0.1"));

      yield* forward(port);
      assert.equal(yield* exchange(port, "again"), "again");
      const probes = (yield* launches).filter((line) => line.includes("command -v"));
      assert.lengthOf(probes, 2);
    }).pipe(Effect.provide(relayLayer)),
  );
});

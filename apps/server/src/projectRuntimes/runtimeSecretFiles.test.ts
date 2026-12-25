import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectRuntimeConfig,
  ProjectRuntimeId,
  ProjectRuntimeTarget,
} from "@t3tools/contracts/projectRuntimes";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import {
  ProcessRunner,
  layer as processRunnerLayer,
  type ProcessRunInput,
} from "../processRunner.ts";
import {
  existingRuntimeSecretFile,
  sweepRuntimeSecretFiles,
  writeRuntimeSecretFile,
} from "./runtimeSecretFiles.ts";

const name = "0123456789abcdef0123456789abcdef";
const otherName = "fedcba9876543210fedcba9876543210";

const baseLayer = processRunnerLayer.pipe(Layer.provideMerge(NodeServices.layer));

const makeTarget = (home: string, execArgs: [string, ...string[]]): ProjectRuntimeTarget => {
  const runtime: ProjectRuntimeConfig = {
    displayName: "Test runtime",
    status: { args: ["true"], runningPattern: "running" },
    start: { args: ["true"] },
    exec: { args: execArgs },
  };
  return {
    projectId: ProjectId.make("project-a"),
    runtimeId: "test-runtime" as ProjectRuntimeId,
    projectRoot: home,
    runtime,
  };
};

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-secret-files-" }),
  );
  const dir = path.join(home, ".t3", "secret-files");
  return { fs, path, home, dir, target: makeTarget(home, ["env", `HOME=${home}`]) };
});

it.live("writes a secret file, then finds it, without the value in argv", () =>
  Effect.gen(function* () {
    const recorded: Array<ProcessRunInput> = [];
    const recording = Layer.effect(
      ProcessRunner,
      Effect.gen(function* () {
        const real = yield* ProcessRunner;
        return ProcessRunner.of({
          ...real,
          run: (input) => {
            recorded.push(input);
            return real.run(input);
          },
        });
      }),
    ).pipe(Layer.provide(baseLayer));
    yield* Effect.gen(function* () {
      const { fs, path, home, dir, target } = yield* setup;
      const value = "cf_token'$(id)";
      const written = yield* writeRuntimeSecretFile(target, name, value);
      assert.equal(written, path.join(home, ".t3", "secret-files", name));
      assert.equal(yield* fs.readFileString(written), value);
      if (!(yield* HostProcess.isWindows)) {
        assert.equal((yield* fs.stat(written)).mode & 0o777, 0o600);
        assert.equal((yield* fs.stat(dir)).mode & 0o777, 0o700);
      }
      assert.equal(yield* existingRuntimeSecretFile(target, name), written);
      assert.isUndefined(yield* existingRuntimeSecretFile(target, otherName));
      assert.isTrue(recorded.length > 0);
      assert.isFalse(recorded.some((input) => input.args.some((arg) => arg.includes(value))));
    }).pipe(Effect.provide(recording));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("never overwrites an existing secret file", () =>
  Effect.gen(function* () {
    const { fs, target } = yield* setup;
    const first = yield* writeRuntimeSecretFile(target, name, "first");
    const second = yield* writeRuntimeSecretFile(target, name, "second");
    assert.equal(second, first);
    assert.equal(yield* fs.readFileString(first), "first");
  }).pipe(Effect.scoped, Effect.provide(baseLayer)),
);

it.live("fails and leaves nothing behind when the exec client drops stdin", () =>
  Effect.gen(function* () {
    const { fs, home, dir, target } = yield* setup;
    const dropping = makeTarget(home, [
      "env",
      `HOME=${home}`,
      "sh",
      "-c",
      'exec "$@" </dev/null',
      "drop-stdin",
    ]);
    const exit = yield* Effect.exit(writeRuntimeSecretFile(dropping, name, "value"));
    assert.isTrue(Exit.isFailure(exit));
    const error = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
    assert.include(JSON.stringify(error), "store_failed");
    assert.isUndefined(yield* existingRuntimeSecretFile(target, name));
    assert.deepEqual(yield* fs.readDirectory(dir), [".gitignore"]);
  }).pipe(Effect.scoped, Effect.provide(baseLayer)),
);

it.live("sweeps only old files and never fails", () =>
  Effect.gen(function* () {
    const { fs, path, home, dir, target } = yield* setup;
    yield* fs.makeDirectory(dir, { recursive: true });
    const oldFile = path.join(dir, name);
    const freshFile = path.join(dir, otherName);
    const notesFile = path.join(dir, "notes");
    const old = DateTime.toDateUtc(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"));
    const writeOld = Effect.fn(function* (file: string) {
      yield* fs.writeFileString(file, "old");
      yield* fs.utimes(file, old, old);
    });
    yield* writeOld(oldFile);
    yield* writeOld(notesFile);
    yield* fs.writeFileString(freshFile, "fresh");
    yield* sweepRuntimeSecretFiles(target);
    assert.isFalse(yield* fs.exists(oldFile));
    assert.isTrue(yield* fs.exists(freshFile));
    assert.isTrue(yield* fs.exists(notesFile));

    yield* writeOld(oldFile);
    yield* writeRuntimeSecretFile(target, "c".repeat(32), "new");
    assert.isFalse(yield* fs.exists(oldFile));
    assert.equal(yield* fs.readFileString(path.join(dir, ".gitignore")), "*\n");

    const bare = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-secret-bare-" }),
    );
    yield* sweepRuntimeSecretFiles(makeTarget(bare, ["env", `HOME=${bare}`]));
    yield* sweepRuntimeSecretFiles(makeTarget(home, ["false"]));
  }).pipe(Effect.scoped, Effect.provide(baseLayer)),
);

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_RUNTIME_PRESETS } from "@t3tools/contracts/projectRuntimePresets";
import type { ProjectRuntimeConfig, ProjectRuntimeId } from "@t3tools/contracts/projectRuntimes";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { HomeDirectory } from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as T3ProjectFileLoaderModule from "../project/T3ProjectFileLoader.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { layer, ProjectRuntimeResolver, runtimeMissingError } from "./ProjectRuntimeResolver.ts";

const projectId = ProjectId.make("project-a");
const dev = PROJECT_RUNTIME_PRESETS.find((preset) => preset.id === "dev")!.runtime;
const runtimeId = (id: string) => id as ProjectRuntimeId;

const detectingOn = (...paths: string[]): ProjectRuntimeConfig => ({
  ...dev,
  detect: { paths },
});

const layerFor = (overrides: DeepPartial<ServerSettings>) =>
  layer.pipe(
    Layer.provideMerge(ServerSettingsService.layerTest(overrides)),
    Layer.provideMerge(T3ProjectFileLoaderModule.layer),
    Layer.provideMerge(NodeServices.layer),
  );

const loads: string[] = [];

const countingLayerFor = (overrides: DeepPartial<ServerSettings>) =>
  layer.pipe(
    Layer.provideMerge(ServerSettingsService.layerTest(overrides)),
    Layer.provideMerge(
      Layer.effect(
        T3ProjectFileLoaderModule.T3ProjectFileLoader,
        Effect.gen(function* () {
          const inner = yield* T3ProjectFileLoaderModule.T3ProjectFileLoader;
          return T3ProjectFileLoaderModule.T3ProjectFileLoader.of({
            load: (root) => {
              loads.push(root);
              return inner.load(root);
            },
          });
        }),
      ).pipe(Layer.provide(T3ProjectFileLoaderModule.layer)),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-resolver-" });
  const workspaceRoot = path.join(parent, "app");
  const home = path.join(parent, "home");
  yield* fs.makeDirectory(workspaceRoot, { recursive: true });
  yield* fs.makeDirectory(home, { recursive: true });
  return { fs, path, workspaceRoot, home };
});

const resolveIn = (workspaceRoot: string, home: string) =>
  Effect.gen(function* () {
    const resolver = yield* ProjectRuntimeResolver;
    return yield* resolver
      .resolve({ projectId, workspaceRoot })
      .pipe(Effect.provideService(HomeDirectory, home));
  });

it.effect("resolves to the host when no runtimes are configured", () =>
  Effect.gen(function* () {
    const { workspaceRoot, home } = yield* setup;
    const resolution = yield* resolveIn(workspaceRoot, home);
    assert.deepEqual(resolution, { kind: "host", source: "auto" });
  }).pipe(Effect.scoped, Effect.provide(layerFor({}))),
);

it.effect("auto picks a runtime once its project detect path exists", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    assert.deepEqual(yield* resolveIn(workspaceRoot, home), { kind: "host", source: "auto" });

    yield* fs.makeDirectory(path.join(workspaceRoot, ".devcontainer"));
    yield* fs.writeFileString(path.join(workspaceRoot, ".devcontainer/devcontainer.json"), "{}");
    const resolution = yield* resolveIn(workspaceRoot, home);
    assert.equal(resolution.kind, "runtime");
    if (resolution.kind === "runtime") {
      assert.equal(resolution.source, "auto");
      assert.equal(resolution.runtimeId, "dev");
    }
  }).pipe(Effect.scoped, Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: dev } }))),
);

it.effect("auto expands ~ and {name} in detect paths", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    yield* fs.makeDirectory(path.join(home, ".dev/devcontainers/app"), { recursive: true });
    const resolution = yield* resolveIn(workspaceRoot, home);
    assert.equal(resolution.kind, "runtime");
  }).pipe(Effect.scoped, Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: dev } }))),
);

it.effect("auto prefers the first matching runtime in map order", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    yield* fs.writeFileString(path.join(workspaceRoot, "marker"), "");
    const resolution = yield* resolveIn(workspaceRoot, home);
    assert.equal(resolution.kind === "runtime" ? resolution.runtimeId : null, "second");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerFor({
        runtimes: {
          [runtimeId("first")]: detectingOn("missing"),
          [runtimeId("second")]: detectingOn("marker"),
          [runtimeId("third")]: detectingOn("marker"),
        },
      }),
    ),
  ),
);

it.effect("a project override picks the runtime, missing, or host regardless of detection", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    yield* fs.writeFileString(path.join(workspaceRoot, "marker"), "");
    const resolver = yield* ProjectRuntimeResolver;
    const resolveWith = (runIn: string) =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        yield* settings.updateSettings({
          projectSettingsOverrides: { [projectId]: { runIn } },
        });
        return yield* resolver
          .resolve({ projectId, workspaceRoot })
          .pipe(Effect.provideService(HomeDirectory, home));
      });

    const chosen = yield* resolveWith("dev");
    assert.equal(chosen.kind, "runtime");
    if (chosen.kind === "runtime") {
      assert.equal(chosen.source, "chosen");
      assert.equal(chosen.detectPath, path.join(workspaceRoot, "marker"));
    }

    assert.deepEqual(yield* resolveWith("gone"), {
      kind: "missing",
      runtimeId: "gone",
      from: "settings",
      reason: "not-configured",
    });
    assert.deepEqual(yield* resolveWith("host"), { kind: "host", source: "chosen" });
  }).pipe(
    Effect.scoped,
    Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: detectingOn("marker") } })),
  ),
);

it.effect("t3.json beats detection and a project override beats t3.json", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    yield* fs.writeFileString(path.join(workspaceRoot, "marker"), "");
    yield* fs.writeFileString(path.join(workspaceRoot, "t3.json"), '{"runIn":"host"}');
    const resolver = yield* ProjectRuntimeResolver;
    const resolve = resolver
      .resolve({ projectId, workspaceRoot })
      .pipe(Effect.provideService(HomeDirectory, home));

    assert.deepEqual(yield* resolve, { kind: "host", source: "chosen" });

    const settings = yield* ServerSettingsService;
    yield* settings.updateSettings({
      projectSettingsOverrides: { [projectId]: { runIn: "dev" } },
    });
    const overridden = yield* resolve;
    assert.equal(overridden.kind, "runtime");
  }).pipe(
    Effect.scoped,
    Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: detectingOn("marker") } })),
  ),
);

it.effect("a t3.json runIn naming an Object.prototype member is a missing runtime", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    yield* fs.writeFileString(path.join(workspaceRoot, "t3.json"), '{"runIn":"constructor"}');
    const resolver = yield* ProjectRuntimeResolver;
    const resolved = yield* resolver
      .resolve({ projectId, workspaceRoot })
      .pipe(Effect.provideService(HomeDirectory, home));

    assert.deepEqual(resolved, {
      kind: "missing",
      runtimeId: "constructor",
      from: "t3.json",
      reason: "not-configured",
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: detectingOn("marker") } })),
  ),
);

it.effect("detect and resolve agree, and both carry the matched expanded path", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    yield* fs.makeDirectory(path.join(workspaceRoot, ".devcontainer"));
    const marker = path.join(workspaceRoot, ".devcontainer/devcontainer.json");
    yield* fs.writeFileString(marker, "{}");
    const resolver = yield* ProjectRuntimeResolver;

    const detected = yield* resolver
      .detect({ workspaceRoot })
      .pipe(Effect.provideService(HomeDirectory, home));
    const resolution = yield* resolveIn(workspaceRoot, home);

    assert.equal(detected?.runtimeId, "dev");
    assert.equal(detected?.detectPath, marker);
    assert.equal(resolution.kind, "runtime");
    if (resolution.kind === "runtime") {
      assert.equal(resolution.runtimeId, detected?.runtimeId);
      assert.equal(resolution.detectPath, detected?.detectPath);
    }
  }).pipe(Effect.scoped, Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: dev } }))),
);

it.effect("detect returns null when no detect path exists", () =>
  Effect.gen(function* () {
    const { workspaceRoot, home } = yield* setup;
    const resolver = yield* ProjectRuntimeResolver;
    const detected = yield* resolver
      .detect({ workspaceRoot })
      .pipe(Effect.provideService(HomeDirectory, home));
    assert.isNull(detected);
  }).pipe(Effect.scoped, Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: dev } }))),
);

it.effect("a t3.json runIn names a runtime while none are configured", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    yield* fs.writeFileString(path.join(workspaceRoot, "t3.json"), '{"runIn":"dev"}');
    const resolution = yield* resolveIn(workspaceRoot, home);

    assert.deepEqual(resolution, {
      kind: "missing",
      runtimeId: "dev",
      from: "t3.json",
      reason: "not-configured",
    });
    if (resolution.kind !== "missing") return;
    const message = runtimeMissingError(projectId, resolution).message;
    assert.include(message, "t3.json");
    assert.include(message, '"dev"');
    assert.include(message, "Host");
  }).pipe(Effect.scoped, Effect.provide(layerFor({}))),
);

const onWindowsCases = [
  {
    name: "chosen configured runtime",
    runIn: "dev",
    marker: true,
    expected: "windows-host",
    id: "dev",
  },
  {
    name: "chosen unknown runtime",
    runIn: "gone",
    marker: true,
    expected: "windows-host",
    id: "gone",
  },
  { name: "auto with a match", runIn: "auto", marker: true, expected: "windows-host", id: "dev" },
  { name: "host", runIn: "host", marker: true, expected: "host", id: undefined },
  { name: "auto without a marker", runIn: "auto", marker: false, expected: "host", id: undefined },
] as const;

it.effect.each(onWindowsCases)("on Windows, $name never resolves to a runtime", (testCase) =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    if (testCase.marker) yield* fs.writeFileString(path.join(workspaceRoot, "marker"), "");
    const settings = yield* ServerSettingsService;
    yield* settings.updateSettings({
      projectSettingsOverrides: { [projectId]: { runIn: testCase.runIn } },
    });
    const resolution = yield* resolveIn(workspaceRoot, home);

    if (testCase.expected === "host") {
      assert.equal(resolution.kind, "host");
      return;
    }
    assert.equal(resolution.kind, "missing");
    if (resolution.kind === "missing") {
      assert.equal(resolution.reason, "windows-host");
      assert.equal(resolution.runtimeId, testCase.id);
    }
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Platform, "win32"),
    Effect.provide(layerFor({ runtimes: { [runtimeId("dev")]: detectingOn("marker") } })),
  ),
);

it.effect("resolveAll loads each project folder's t3.json once", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, home } = yield* setup;
    const other = path.join(path.dirname(workspaceRoot), "other");
    yield* fs.makeDirectory(other, { recursive: true });
    yield* fs.writeFileString(path.join(workspaceRoot, "t3.json"), '{"runIn":"host"}');
    const resolver = yield* ProjectRuntimeResolver;
    const inputs = [
      { projectId: ProjectId.make("p1"), workspaceRoot },
      { projectId: ProjectId.make("p2"), workspaceRoot },
      { projectId: ProjectId.make("p3"), workspaceRoot: other },
    ];

    loads.length = 0;
    const all = yield* resolver.resolveAll(inputs).pipe(Effect.provideService(HomeDirectory, home));
    assert.equal(loads.length, 2);

    const one = yield* Effect.forEach(inputs, (input) =>
      resolver.resolve(input).pipe(Effect.provideService(HomeDirectory, home)),
    );
    assert.deepEqual(all, one);
  }).pipe(
    Effect.scoped,
    Effect.provide(countingLayerFor({ runtimes: { [runtimeId("dev")]: dev } })),
  ),
);

const timedOutLayerFor = (overrides: DeepPartial<ServerSettings>) =>
  layer.pipe(
    Layer.provideMerge(ServerSettingsService.layerTest(overrides)),
    Layer.provideMerge(
      Layer.succeed(
        T3ProjectFileLoaderModule.T3ProjectFileLoader,
        T3ProjectFileLoaderModule.T3ProjectFileLoader.of({
          load: (workspaceRoot) =>
            Effect.fail(
              new T3ProjectFileLoaderModule.T3ProjectFileLoadError({
                operation: "read",
                workspaceRoot,
                filePath: `${workspaceRoot}/t3.json`,
                cause: new Error("timed out"),
              }),
            ),
        }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

it.effect("a t3.json read that times out never falls back to the host", () =>
  Effect.gen(function* () {
    const { workspaceRoot, home } = yield* setup;
    const resolution = yield* resolveIn(workspaceRoot, home);
    assert.equal(resolution.kind, "missing");
    if (resolution.kind === "missing") assert.equal(resolution.reason, "project-file-timeout");
  }).pipe(
    Effect.scoped,
    Effect.provide(timedOutLayerFor({ runtimes: { [runtimeId("dev")]: dev } })),
  ),
);

it.effect("a chosen Run in setting doesn't need t3.json to be readable", () =>
  Effect.gen(function* () {
    const { workspaceRoot, home } = yield* setup;
    assert.equal((yield* resolveIn(workspaceRoot, home)).kind, "runtime");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      timedOutLayerFor({ runIn: runtimeId("dev"), runtimes: { [runtimeId("dev")]: dev } }),
    ),
  ),
);

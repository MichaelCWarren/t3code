import {
  type ProjectRuntimeConfig,
  type ProjectRuntimeId,
  RUN_IN_AUTO,
  RUN_IN_HOST,
} from "@t3tools/contracts/projectRuntimes";
import { RuntimeMissingError } from "@t3tools/contracts/projectRuntimeState";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  expandProjectRuntimeArgs,
  hasProjectRuntimes,
  projectRuntimeById,
} from "@t3tools/shared/projectRuntimes";
import {
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { fileBasename } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { T3ProjectFileLoader } from "../project/T3ProjectFileLoader.ts";
import { ServerSettingsService } from "../serverSettings.ts";

export type ProjectRuntimeResolution =
  | { readonly kind: "host"; readonly source: "auto" | "chosen" }
  | {
      readonly kind: "runtime";
      readonly source: "auto" | "chosen";
      readonly runtimeId: ProjectRuntimeId;
      readonly runtime: ProjectRuntimeConfig;
      /** Where a chosen runtime was picked: only `settings` is the person's own choice. */
      readonly from?: "t3.json" | "settings";
      /** The first of the runtime's own detect paths that exists: the definition it was picked or approved by. */
      readonly detectPath?: string;
    }
  // A chosen id that is not configured must not fall back to the host: the user picked a runtime.
  | {
      readonly kind: "missing";
      readonly runtimeId: string;
      readonly from: "t3.json" | "settings";
      readonly reason: "not-configured" | "windows-host" | "project-file-timeout";
    };

export const runtimeMissingError = (
  projectId: ProjectId,
  resolution: Extract<ProjectRuntimeResolution, { kind: "missing" }>,
) =>
  new RuntimeMissingError({
    projectId,
    runtimeId: resolution.runtimeId,
    from: resolution.from,
    reason: resolution.reason,
  });

type LoadedProjectFile = T3ProjectFile | "timed-out" | null;

interface ResolveInput {
  readonly projectId: ProjectId | null;
  readonly workspaceRoot: string;
}

export class ProjectRuntimeResolver extends Context.Service<
  ProjectRuntimeResolver,
  {
    /** `workspaceRoot` is the project's root, not a thread worktree. Never fails. */
    readonly resolve: (input: ResolveInput) => Effect.Effect<ProjectRuntimeResolution>;
    /** Results in input order. Reads settings once and loads each workspace root's t3.json once. */
    readonly resolveAll: (
      inputs: ReadonlyArray<ResolveInput>,
    ) => Effect.Effect<ReadonlyArray<ProjectRuntimeResolution>>;
    /** The first runtime, in settings order, with a detect path that exists. Never fails. */
    readonly detect: (input: { readonly workspaceRoot: string }) => Effect.Effect<{
      readonly runtimeId: ProjectRuntimeId;
      readonly runtime: ProjectRuntimeConfig;
      readonly detectPath: string;
    } | null>;
  }
>()("t3/projectRuntimes/ProjectRuntimeResolver") {}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettingsService;
  const projectFileLoader = yield* T3ProjectFileLoader;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  /** The absolute path when it exists, else null. */
  const existingDetectPath = Effect.fn("ProjectRuntimeResolver.existingDetectPath")(function* (
    detectPath: string,
    workspaceRoot: string,
  ) {
    const expanded = expandProjectRuntimeArgs([detectPath], {
      name: fileBasename(workspaceRoot),
      projectRoot: workspaceRoot,
    });
    if (expanded._tag === "Missing") return null;
    const home = expandHomePath(expanded.args[0]!, yield* HostProcess.HomeDirectory);
    const absolute = path.isAbsolute(home) ? home : path.join(workspaceRoot, home);
    return (yield* fs.exists(absolute).pipe(Effect.orElseSucceed(() => false))) ? absolute : null;
  });

  const matchedDetectPath = Effect.fn("ProjectRuntimeResolver.matchedDetectPath")(function* (
    runtime: ProjectRuntimeConfig,
    workspaceRoot: string,
  ) {
    for (const detectPath of runtime.detect?.paths ?? []) {
      const matched = yield* existingDetectPath(detectPath, workspaceRoot);
      if (matched !== null) return matched;
    }
    return null;
  });

  const detectIn = Effect.fn("ProjectRuntimeResolver.detectIn")(function* (
    settings: ServerSettings,
    workspaceRoot: string,
  ) {
    for (const [runtimeId, runtime] of Object.entries(settings.runtimes ?? {})) {
      const detectPath = yield* matchedDetectPath(runtime, workspaceRoot);
      if (detectPath !== null) {
        return { runtimeId: runtimeId as ProjectRuntimeId, runtime, detectPath };
      }
    }
    return null;
  });

  const detect: ProjectRuntimeResolver["Service"]["detect"] = Effect.fn(
    "ProjectRuntimeResolver.detect",
  )(function* ({ workspaceRoot }) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
    return yield* detectIn(settings, workspaceRoot);
  });

  const resolveWith = Effect.fn("ProjectRuntimeResolver.resolveWith")(function* (
    settings: ServerSettings,
    projectFile: LoadedProjectFile,
    { projectId, workspaceRoot }: ResolveInput,
  ) {
    const setting = resolveProjectSettings(settings, projectId).settings.runIn;
    const timedOut = projectFile === "timed-out";
    // The file may name a runtime, so guessing here could run the project on the host.
    if (timedOut && setting === null && hasProjectRuntimes(settings.runtimes)) {
      return {
        kind: "missing",
        runtimeId: RUN_IN_AUTO,
        from: "t3.json",
        reason: "project-file-timeout",
      } as const;
    }
    const { value: runIn, source } = resolveProjectFileBackedSetting(
      "runIn",
      setting,
      timedOut ? null : projectFile,
    );
    const from = source === "t3.json" ? "t3.json" : "settings";
    const runtimes = settings.runtimes ?? {};
    const onWindows = yield* HostProcess.isWindows;

    if (runIn === RUN_IN_HOST) return { kind: "host", source: "chosen" } as const;
    if (runIn !== RUN_IN_AUTO) {
      if (onWindows) {
        return { kind: "missing", runtimeId: runIn, from, reason: "windows-host" } as const;
      }
      const runtime = projectRuntimeById(runtimes, runIn);
      if (runtime === undefined) {
        return { kind: "missing", runtimeId: runIn, from, reason: "not-configured" } as const;
      }
      const detectPath = yield* matchedDetectPath(runtime, workspaceRoot);
      return {
        kind: "runtime",
        source: "chosen",
        from,
        runtimeId: runIn as ProjectRuntimeId,
        runtime,
        ...(detectPath === null ? {} : { detectPath }),
      } as const;
    }

    if (onWindows && !hasProjectRuntimes(runtimes))
      return { kind: "host", source: "auto" } as const;
    const detected = yield* detectIn(settings, workspaceRoot);
    if (detected === null) return { kind: "host", source: "auto" } as const;
    return onWindows
      ? ({
          kind: "missing",
          runtimeId: detected.runtimeId,
          from,
          reason: "windows-host",
        } as const)
      : ({ kind: "runtime", source: "auto", ...detected } as const);
  });

  const loadProjectFile = (workspaceRoot: string): Effect.Effect<LoadedProjectFile> =>
    projectFileLoader
      .load(workspaceRoot)
      .pipe(
        Effect.map(Option.getOrNull),
        Effect.catchTags({ T3ProjectFileLoadError: () => Effect.succeed("timed-out" as const) }),
      );

  const resolve: ProjectRuntimeResolver["Service"]["resolve"] = Effect.fn(
    "ProjectRuntimeResolver.resolve",
  )(function* (input) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
    const projectFile = yield* loadProjectFile(input.workspaceRoot);
    return yield* resolveWith(settings, projectFile, input);
  });

  const resolveAll: ProjectRuntimeResolver["Service"]["resolveAll"] = Effect.fn(
    "ProjectRuntimeResolver.resolveAll",
  )(function* (inputs) {
    if (inputs.length === 0) return [];
    const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
    const roots = [...new Set(inputs.map((input) => input.workspaceRoot))];
    const files = new Map<string, LoadedProjectFile>();
    yield* Effect.forEach(
      roots,
      (root) =>
        loadProjectFile(root).pipe(
          Effect.map((loaded) => {
            files.set(root, loaded);
          }),
        ),
      { concurrency: 4, discard: true },
    );
    return yield* Effect.forEach(inputs, (input) =>
      resolveWith(settings, files.get(input.workspaceRoot) ?? null, input),
    );
  });

  return ProjectRuntimeResolver.of({ resolve, resolveAll, detect });
});

export const layer = Layer.effect(ProjectRuntimeResolver, make);

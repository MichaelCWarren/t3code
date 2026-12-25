import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProjectRuntimeId, type ProjectRuntimeConfig } from "@t3tools/contracts/projectRuntimes";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type { ProjectRuntimeResolution } from "./ProjectRuntimeResolver.ts";
import * as Kit from "./ProjectRuntimes.testkit.ts";
import * as RuntimeServiceTestkit from "./RuntimeService.testkit.ts";
import { threadHostPathMapper } from "./threadHostPathMapper.ts";

const threadId = ThreadId.make("thread:runtime-paths");
const projectId = ProjectId.make("project:runtime-paths");
const containerShot = "/tmp/claude-1000/shot.png";

const runtimeConfig = (extra: Partial<ProjectRuntimeConfig> = {}): ProjectRuntimeConfig => ({
  displayName: "Dev container",
  status: { args: ["status"], runningPattern: "running" },
  start: { args: ["start"] },
  exec: { args: ["exec"] },
  pathMap: [{ hostPath: "/Users/me/tmp", runtimePath: "/tmp" }],
  ...extra,
});

const runtimeResolution = (config: ProjectRuntimeConfig): ProjectRuntimeResolution => ({
  kind: "runtime",
  source: "chosen",
  runtimeId: ProjectRuntimeId.make("devcontainer"),
  runtime: config,
});

const failingThreadLookup = Layer.effect(
  ThreadManagementService.ThreadManagementService,
  Effect.map(ThreadManagementService.ThreadManagementService, (threads) =>
    ThreadManagementService.ThreadManagementService.of({
      ...threads,
      getThreadShell: (id) => Effect.fail(new OrchestratorProjectionError({ threadId: id })),
    }),
  ),
);

type ThreadSetup = "live" | "host" | "missing" | "failing";

const mapperFor = (thread: ThreadSetup, resolution: ProjectRuntimeResolution) =>
  Effect.gen(function* () {
    const folders = yield* Kit.makeFolders;
    const world = Kit.layer({ settings: {}, home: folders.home });
    return yield* Effect.gen(function* () {
      if (thread !== "missing") {
        yield* Kit.createProject({ projectId, workspaceRoot: folders.workspaceRoot });
        yield* Kit.createThread({
          threadId,
          projectId,
          ...(thread === "host" ? { runIn: "host" as const } : {}),
        });
      }
      return yield* threadHostPathMapper(threadId);
    }).pipe(
      Effect.provide(
        Layer.merge(
          thread === "failing" ? failingThreadLookup.pipe(Layer.provideMerge(world)) : world,
          RuntimeServiceTestkit.layerTestWith({
            getProjectRuntime: () =>
              Effect.succeed({ resolution, state: undefined, projectRoot: folders.workspaceRoot }),
          }),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("maps absolute runtime paths through the runtime path map", () =>
  Effect.gen(function* () {
    const map = yield* mapperFor("live", runtimeResolution(runtimeConfig()));
    expect(map(containerShot)).toBe("/Users/me/tmp/claude-1000/shot.png");
    expect(map("/opt/x.txt")).toBe("/opt/x.txt");
    expect(map("notes.md")).toBe("notes.md");
    expect(map("//server/share/a.png")).toBe("//server/share/a.png");

    // A "/" entry would otherwise swallow network paths.
    const rootMap = yield* mapperFor(
      "live",
      runtimeResolution(
        runtimeConfig({ pathMap: [{ hostPath: "/Users/me/root", runtimePath: "/" }] }),
      ),
    );
    expect(rootMap("/opt/x.txt")).toBe("/Users/me/root/opt/x.txt");
    expect(rootMap("notes.md")).toBe("notes.md");
    expect(rootMap("//server/share/a.png")).toBe("//server/share/a.png");
  }),
);

it.effect.each([
  ["host resolution", "live", { kind: "host", source: "auto" }],
  [
    "agents routed to the host",
    "live",
    runtimeResolution(runtimeConfig({ routes: { agents: false } })),
  ],
  ["host thread", "host", runtimeResolution(runtimeConfig())],
  ["missing thread", "missing", runtimeResolution(runtimeConfig())],
  // The thread exists, so only the failed lookup leaves the path alone.
  ["failing thread lookup", "failing", runtimeResolution(runtimeConfig())],
] as const satisfies ReadonlyArray<readonly [string, ThreadSetup, ProjectRuntimeResolution]>)(
  "leaves paths unchanged for %s",
  ([, thread, resolution]) =>
    Effect.gen(function* () {
      const map = yield* mapperFor(thread, resolution);
      expect(map(containerShot)).toBe(containerShot);
    }),
);

import { expect, it } from "@effect/vitest";
import { ProjectRuntimeId, ThreadId, type ProjectRuntimeConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RuntimeService from "./RuntimeService.ts";
import { threadHostPathMapper } from "./threadHostPathMapper.ts";

const threadId = ThreadId.make("thread:runtime-paths");
const containerShot = "/tmp/claude-1000/shot.png";

const runtimeConfig = (extra: Partial<ProjectRuntimeConfig> = {}): ProjectRuntimeConfig => ({
  displayName: "Dev container",
  status: { args: ["status"], runningPattern: "running" },
  start: { args: ["start"] },
  exec: { args: ["exec"] },
  pathMap: [{ hostPath: "/Users/me/tmp", runtimePath: "/tmp" }],
  ...extra,
});

const runtimeResolution = (config: ProjectRuntimeConfig) => ({
  kind: "runtime" as const,
  source: "chosen" as const,
  runtimeId: ProjectRuntimeId.make("devcontainer"),
  runtime: config,
});

const mapperFor = (
  getThreadShell: ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"],
  resolution: unknown,
) =>
  threadHostPathMapper(threadId).pipe(
    Effect.provide(
      Layer.merge(
        Layer.mock(ThreadManagementService.ThreadManagementService)({ getThreadShell }),
        Layer.mock(RuntimeService.RuntimeService)({
          getProjectRuntime: () =>
            Effect.succeed({ resolution, state: undefined, projectRoot: "/repo" } as never),
        }),
      ),
    ),
  );

const liveShell = () => Effect.succeed(liveThreadShell(threadId));

it.effect("maps absolute runtime paths through the runtime path map", () =>
  Effect.gen(function* () {
    const map = yield* mapperFor(liveShell, runtimeResolution(runtimeConfig()));
    expect(map(containerShot)).toBe("/Users/me/tmp/claude-1000/shot.png");
    expect(map("/opt/x.txt")).toBe("/opt/x.txt");
    expect(map("notes.md")).toBe("notes.md");
    expect(map("//server/share/a.png")).toBe("//server/share/a.png");

    // A "/" entry would otherwise swallow network paths.
    const rootMap = yield* mapperFor(
      liveShell,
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
  ["host resolution", liveShell, { kind: "host", source: "auto" }],
  [
    "agents routed to the host",
    liveShell,
    runtimeResolution(runtimeConfig({ routes: { agents: false } })),
  ],
  ["missing thread", () => Effect.succeed(null), runtimeResolution(runtimeConfig())],
  [
    "failing thread lookup",
    () => Effect.fail(new Error("lookup failed") as never),
    runtimeResolution(runtimeConfig()),
  ],
] as const)("leaves paths unchanged for %s", ([, getThreadShell, resolution]) =>
  Effect.gen(function* () {
    const map = yield* mapperFor(getThreadShell, resolution);
    expect(map(containerShot)).toBe(containerShot);
  }),
);

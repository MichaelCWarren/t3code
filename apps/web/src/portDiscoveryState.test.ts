import {
  CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS,
  type DiscoveredLocalServer,
  PREVIEW_URL_MAX_LENGTH,
} from "@t3tools/contracts/preview";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectRuntimeId } from "@t3tools/contracts/projectRuntimes";
import { describe, expect, it } from "vite-plus/test";

import {
  boundConfiguredLocalServerUrls,
  isProjectRuntimeServer,
  threadOwnsServer,
} from "./portDiscoveryState";

describe("boundConfiguredLocalServerUrls", () => {
  it("keeps subscription payloads within the discovery RPC bounds", () => {
    const urls = Array.from(
      { length: CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS + 1 },
      (_, index) => `http://localhost:${3_000 + index}`,
    );
    urls.unshift(
      "https://example.com",
      "not a URL",
      `http://localhost/${"a".repeat(PREVIEW_URL_MAX_LENGTH)}`,
    );

    const bounded = boundConfiguredLocalServerUrls(urls);

    expect(bounded).toHaveLength(CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS);
    expect(bounded.every((url) => url.startsWith("http://localhost:"))).toBe(true);
  });
});

describe("threadOwnsServer", () => {
  const thread = ThreadId.make("thread-a");
  const project = ProjectId.make("project-a");
  const server = (overrides: Partial<DiscoveredLocalServer>): DiscoveredLocalServer => ({
    host: "localhost",
    port: 3000,
    url: "http://localhost:3000",
    processName: null,
    pid: null,
    terminal: null,
    ...overrides,
  });
  const runtime = (projectId: ProjectId) => ({
    runtime: { projectId, runtimeId: "dev" as ProjectRuntimeId },
  });

  it("matches a runtime entry by project", () => {
    const entry = server(runtime(project));
    expect(isProjectRuntimeServer(entry, project)).toBe(true);
    expect(threadOwnsServer(entry, thread, project)).toBe(true);
  });

  it("drops a runtime entry of another project or without a project", () => {
    const entry = server(runtime(ProjectId.make("project-b")));
    expect(isProjectRuntimeServer(entry, project)).toBe(false);
    expect(threadOwnsServer(entry, thread, project)).toBe(false);
    expect(threadOwnsServer(server(runtime(project)), thread, null)).toBe(false);
  });

  it("keeps the terminal and agent matches", () => {
    expect(
      threadOwnsServer(server({ terminal: { threadId: thread, terminalId: "t" } }), thread, null),
    ).toBe(true);
    expect(threadOwnsServer(server({ agent: { threadId: thread } }), thread, null)).toBe(true);
    expect(
      threadOwnsServer(server({ agent: { threadId: ThreadId.make("thread-b") } }), thread, project),
    ).toBe(false);
  });
});

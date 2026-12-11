import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type DiscoveredLocalServer,
  type ProjectRuntimeId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const shell = vi.hoisted(() => ({ openExternal: vi.fn(async (_url: string) => undefined) }));

vi.mock("~/env", () => ({ isElectron: true }));
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => true) as never,
}));
vi.mock(import("../../state/portForwards"), async (importOriginal) => ({
  ...(await importOriginal()),
  canForwardPorts: () => true,
  useForwardLocality: () => "remote" as const,
  usePortForwards: () => [],
  forwardPort: (async (environmentId: string, remotePort: number) => ({
    environmentId,
    remotePort,
    localPort: 45000,
  })) as never,
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironment: (() => ({
    connection: { phase: "connected" },
    entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
    serverConfig: { environment: { capabilities: { localServerStop: true } } },
  })) as never,
}));
vi.mock(import("../../localApi"), async (importOriginal) => ({
  ...(await importOriginal()),
  readLocalApi: (() => ({ shell })) as never,
}));

vi.mock(import("../../portDiscoveryState"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadDiscoveredPorts: () => [
    {
      pid: null,
      port: 4000,
      url: "http://localhost:4000",
      terminal: null,
      processName: null,
      runtime: {
        projectId: ProjectId.make("project-a"),
        runtimeId: "dev" as ProjectRuntimeId,
        url: "https://app.test",
      },
    } as DiscoveredLocalServer,
    ...Array.from(
      { length: 10 },
      (_, index) =>
        ({
          pid: index,
          port: 3000 + index,
          url: `http://localhost:${3000 + index}`,
          terminal: null,
          processName: "node",
        }) as DiscoveredLocalServer,
    ),
  ],
}));

import { render } from "../../../test/render";
import { ThreadServersPanel } from "./ThreadServersPanel";

const panel = (threadId: string) => (
  <ThreadServersPanel
    environmentId={EnvironmentId.make("env")}
    threadId={ThreadId.make(threadId)}
    projectId={null}
  />
);

it("opens a remote server in the system browser through the forward a modified click starts", async () => {
  shell.openExternal.mockClear();
  await using _screen = await render(panel("a"));
  await page.getByText("localhost:3000", { exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await vi.waitFor(() =>
    expect(shell.openExternal).toHaveBeenCalledWith("http://localhost:45000/"),
  );
});

it("names a runtime's server by its address, labels it Runtime, and offers no stop for it", async () => {
  await using _screen = await render(panel("a"));
  await expect.element(page.getByText("app.test", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Runtime · localhost:4000", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Stop localhost:3000" }))
    .toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Stop localhost:4000" }))
    .not.toBeInTheDocument();
});

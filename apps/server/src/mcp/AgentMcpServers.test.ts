import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  type ProjectRuntimeConfig,
  type ProjectRuntimeId,
  type RuntimeRunState,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { layer as processRunnerLayer } from "../processRunner.ts";
import * as RuntimeServiceTestkit from "../projectRuntimes/RuntimeService.testkit.ts";
import * as AgentMcpServers from "./AgentMcpServers.ts";
import {
  mergeAgentMcpServers,
  parseClaudeJson,
  parseCodexToml,
  withIcons,
} from "./AgentMcpServers.ts";
import * as McpServerIcons from "./McpServerIcons.ts";

const claude = { agent: "Claude", driver: ProviderDriverKind.make("claudeAgent") };

const runtimeConfig = (
  exec: Partial<ProjectRuntimeConfig["exec"]>,
  rest: Partial<ProjectRuntimeConfig> = {},
): ProjectRuntimeConfig => ({
  displayName: "Dev container",
  status: { args: ["true"], runningPattern: "running" },
  start: { args: ["true"] },
  exec: { args: ["env"], cwd: "args", ...exec },
  ...rest,
});

// The -u flags keep the developer's real config folders out of the test.
const execInHome = (home: string): ProjectRuntimeConfig["exec"]["args"] => [
  "env",
  "-u",
  "CLAUDE_CONFIG_DIR",
  "-u",
  "CODEX_HOME",
  "-u",
  "CURSOR_CONFIG_DIR",
  "-u",
  "FX_HOME",
  `HOME=${home}`,
];

const target = (
  runtime: ProjectRuntimeConfig,
  state: RuntimeRunState | undefined,
  runtimeId = "dev",
) => ({
  runtimeId: runtimeId as ProjectRuntimeId,
  runtime,
  projectRoot: "/work/app",
  projectTitle: "app",
  state,
});

const layerWith = (
  targets: ReadonlyArray<ReturnType<typeof target>>,
  icons?: Layer.Layer<McpServerIcons.McpServerIcons>,
) =>
  AgentMcpServers.layer.pipe(
    Layer.provideMerge(icons ?? Layer.empty),
    Layer.provideMerge(
      RuntimeServiceTestkit.layerTestWith({ knownTargets: Effect.succeed(targets) }),
    ),
    Layer.provideMerge(processRunnerLayer),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(NodeCrypto.layer),
  );

const usher = { mcpServers: { usher: { command: "/mnt/usher/bin/usher", args: ["mcp"] } } };

const claudeFile = (path: string, file: unknown) => ({
  ...claude,
  path,
  runtimePath: path,
  parse: parseClaudeJson,
  text: JSON.stringify(file),
});

it("brings references along and leaves written secrets for the user", () => {
  const [server] = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        tracker: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: {
            Authorization: "Bearer sk-live-123",
            "X-Team": "${TEAM_ID}",
            "X-Key": "${KEY:-sk-live-456}",
            "X-Debug": "",
          },
        },
      },
    }),
  );
  assert.deepStrictEqual(server?.transport, {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [
      { name: "Authorization", value: "", sensitive: true },
      { name: "X-Team", value: "${TEAM_ID}", sensitive: false },
      { name: "X-Key", value: "", sensitive: true },
      { name: "X-Debug", value: "", sensitive: false },
    ],
  });
  assert.deepStrictEqual(server?.valuesToEnter, ["Authorization header", "X-Key header"]);
});

it("reads Codex's passed-through variables and bearer token as references", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
args = ["--stdio"]
env_vars = ["NOTES_HOME", "NOTES_TEAM", { name = "NOTES_LOG", source = "local" }]
cwd = "/srv"

[mcp_servers.notes.env]
NOTES_TEAM = "\${TEAM}"

[mcp_servers.tracker]
url = "https://tracker.example/mcp"
bearer_token_env_var = "TRACKER_TOKEN"
enabled = false
`);
  assert.deepStrictEqual(
    servers.map(({ name, transport, dropped, disabled }) => ({
      name,
      transport,
      dropped,
      disabled,
    })),
    [
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: ["--stdio"],
          // The value written out wins over the one passed through; an unset one is skipped.
          env: [
            { name: "NOTES_TEAM", value: "${TEAM}", sensitive: false },
            { name: "NOTES_HOME", value: "${NOTES_HOME:-}", sensitive: false },
            { name: "NOTES_LOG", value: "${NOTES_LOG:-}", sensitive: false },
          ],
        },
        dropped: ["cwd"],
        disabled: false,
      },
      {
        name: "tracker",
        transport: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: [{ name: "Authorization", value: "Bearer ${TRACKER_TOKEN}", sensitive: false }],
        },
        dropped: [],
        disabled: true,
      },
    ],
  );
});

it.effect("lists a server several agents share once, with each file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const notes = { command: "notes-mcp", args: [] };
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          notes,
          old: { type: "sse", url: "https://old.example" },
          live: { type: "ws", url: "wss://live.example" },
        },
      }),
    );
    yield* fs.makeDirectory(path.join(home, ".cursor"));
    // Cursor allows comments.
    yield* fs.writeFileString(
      path.join(home, ".cursor", "mcp.json"),
      `{ // mine\n "mcpServers": ${JSON.stringify({ notes })} }`,
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { CURSOR_CONFIG_DIR: path.join(home, "cli") }),
    );
    assert.deepStrictEqual(
      servers.map(({ name, unsupported, sources }) => ({ name, unsupported, sources })),
      [
        {
          name: "notes",
          unsupported: undefined,
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
            },
            {
              agent: "Grok Build",
              driver: ProviderDriverKind.make("cursor"),
              file: "~/.cursor/mcp.json",
            },
          ],
        },
        {
          name: "old",
          unsupported: "sse",
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
            },
          ],
        },
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(layerWith([]))),
);

it("merges a runtime's copy of a server into the host row, each path shortened by its own home", () => {
  const runtime = { id: "dev", displayName: "Dev container", projectTitle: "t3code" };
  const notes = { command: "notes-mcp", args: [] };
  const servers = mergeAgentMcpServers([
    {
      home: "/Users/me",
      files: [claudeFile("/Users/me/.claude.json", { mcpServers: { notes } })],
    },
    {
      home: "/home/vscode",
      runtime,
      files: [
        claudeFile("/home/vscode/.claude.json", {
          mcpServers: { notes },
          projects: {
            "/Users/me/proj": { mcpServers: { linter: { command: "lint-mcp", args: [] } } },
          },
        }),
      ],
    },
  ]);
  assert.deepStrictEqual(
    servers.map(({ name, sources }) => ({ name, sources })),
    [
      {
        name: "notes",
        sources: [
          { ...claude, file: "~/.claude.json" },
          { ...claude, file: "~/.claude.json", runtime },
        ],
      },
      {
        name: "linter",
        sources: [{ ...claude, file: "~/.claude.json", project: "/Users/me/proj", runtime }],
      },
    ],
  );
});

it.effect("skips the icon lookup for a runtime's loopback server and no other", () =>
  Effect.gen(function* () {
    const requested: Array<string> = [];
    const icons = McpServerIcons.McpServerIcons.of({
      iconFor: (url) =>
        Effect.sync(() => {
          requested.push(url);
          return `data:image/png;base64,${url}`;
        }),
    });
    const http = (url: string) => ({ type: "http", url });
    const servers = mergeAgentMcpServers([
      {
        home: "/Users/me",
        files: [
          claudeFile("/Users/me/.claude.json", {
            mcpServers: { local: http("http://127.0.0.1:5000/mcp") },
          }),
        ],
      },
      {
        home: "/home/vscode",
        runtime: { id: "dev", displayName: "Dev container", projectTitle: "t3code" },
        files: [
          claudeFile("/home/vscode/.claude.json", {
            mcpServers: {
              dev: http("http://localhost:4000/mcp"),
              tracker: http("https://tracker.example/mcp"),
            },
          }),
        ],
      },
    ]);
    const withIconRows = yield* withIcons(servers, icons);
    assert.deepStrictEqual(requested, ["http://127.0.0.1:5000/mcp", "https://tracker.example/mcp"]);
    assert.deepStrictEqual(
      withIconRows.flatMap(({ name, icon }) => (icon === undefined ? [] : [name])),
      ["local", "tracker"],
    );
  }),
);

const listWith = (hostHome: string) =>
  AgentMcpServers.AgentMcpServers.pipe(
    Effect.flatMap((agentServers) => agentServers.list),
    Effect.provideService(HostProcess.HomeDirectory, hostHome),
    Effect.provideService(HostProcess.Environment, {}),
  );

const temp = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-mcp-" }));
  return { fs, path, dir };
}).pipe(Effect.provide(NodeServices.layer));

const runtimeRef = { id: "dev", displayName: "Dev container", projectTitle: "app" };

it.live("reads a running runtime's own agent config with its home and labels the source", () =>
  Effect.gen(function* () {
    const { fs, path, dir } = yield* temp;
    const hostHome = path.join(dir, "host");
    const runtimeHome = path.join(dir, "runtime");
    yield* fs.makeDirectory(hostHome);
    yield* fs.makeDirectory(runtimeHome);
    yield* fs.writeFileString(path.join(runtimeHome, ".claude.json"), JSON.stringify(usher));
    const runtime = runtimeConfig({ args: execInHome(runtimeHome) });
    const { servers, runtimesNotRead } = yield* listWith(hostHome).pipe(
      Effect.provide(layerWith([target(runtime, "running")])),
    );
    assert.deepStrictEqual(
      servers.map(({ name, sources }) => ({ name, sources })),
      [
        {
          name: "usher",
          sources: [{ ...claude, file: "~/.claude.json", runtime: runtimeRef }],
        },
      ],
    );
    assert.deepStrictEqual(runtimesNotRead, []);
  }).pipe(Effect.scoped),
);

it.live("a runtime's CLAUDE_CONFIG_DIR picks the file the agents read", () =>
  Effect.gen(function* () {
    const { fs, path, dir } = yield* temp;
    const hostHome = path.join(dir, "host");
    const runtimeHome = path.join(dir, "runtime");
    const other = path.join(dir, "other");
    yield* Effect.forEach([hostHome, runtimeHome, other], (folder) => fs.makeDirectory(folder));
    yield* fs.writeFileString(path.join(other, ".claude.json"), JSON.stringify(usher));
    const runtime = runtimeConfig(
      { args: execInHome(runtimeHome) },
      { env: { CLAUDE_CONFIG_DIR: other } },
    );
    const { servers } = yield* listWith(hostHome).pipe(
      Effect.provide(layerWith([target(runtime, "running")])),
    );
    assert.deepStrictEqual(
      servers.map(({ name }) => name),
      ["usher"],
    );
  }).pipe(Effect.scoped),
);

it.live("a runtime that isn't running is named and never exec'd", () =>
  Effect.gen(function* () {
    const { fs, path, dir } = yield* temp;
    const runtime = runtimeConfig({ args: ["sh", "-c", `touch ${path.join(dir, "ran")}`, "x"] });
    const { runtimesNotRead } = yield* listWith(dir).pipe(
      Effect.provide(
        layerWith([
          target(runtime, undefined, "never-seen"),
          target(runtime, "stopped", "stopped"),
          target(runtime, "starting", "starting"),
          target(runtime, "error", "error"),
        ]),
      ),
    );
    assert.deepStrictEqual(
      runtimesNotRead.map(({ id, reason }) => ({ id, reason })),
      [
        { id: "never-seen", reason: "notRunning" },
        { id: "stopped", reason: "notRunning" },
        { id: "starting", reason: "notRunning" },
        { id: "error", reason: "notRunning" },
      ],
    );
    assert.isFalse(yield* fs.exists(path.join(dir, "ran")));
  }).pipe(Effect.scoped),
);

it.live("a runtime that can't be read is named as failed and the host list still returns", () =>
  Effect.gen(function* () {
    const { fs, path, dir } = yield* temp;
    yield* fs.writeFileString(path.join(dir, ".claude.json"), JSON.stringify(usher));
    const runtime = runtimeConfig({ args: ["sh", "-c", "exit 125", "x"], failureExitCode: 125 });
    // The same runtime id in another project reads fine, which must not hide this failure.
    const readable = {
      ...target(runtimeConfig({ args: execInHome(dir) }), "running"),
      projectRoot: "/work/other",
    };
    const { servers, runtimesNotRead } = yield* listWith(dir).pipe(
      Effect.provide(layerWith([readable, target(runtime, "running")])),
    );
    assert.deepStrictEqual(
      servers.map(({ name }) => name),
      ["usher"],
    );
    assert.deepStrictEqual(runtimesNotRead, [{ ...runtimeRef, reason: "failed" }]);
  }).pipe(Effect.scoped),
);

it.live("output over the cap is a failed read, not a partial list", () =>
  Effect.gen(function* () {
    const { fs, path, dir } = yield* temp;
    const runtimeHome = path.join(dir, "runtime");
    yield* fs.makeDirectory(runtimeHome);
    const padding = "x".repeat(5 * 1024 * 1024);
    yield* fs.writeFileString(
      path.join(runtimeHome, ".claude.json"),
      JSON.stringify({ ...usher, padding }),
    );
    const runtime = runtimeConfig({ args: execInHome(runtimeHome) });
    const { servers, runtimesNotRead } = yield* listWith(dir).pipe(
      Effect.provide(layerWith([target(runtime, "running")])),
    );
    assert.deepStrictEqual(servers, []);
    assert.deepStrictEqual(runtimesNotRead, [{ ...runtimeRef, reason: "failed" }]);
  }).pipe(Effect.scoped),
);

it.live("no icon lookup for a runtime-only loopback URL", () =>
  Effect.gen(function* () {
    const { fs, path, dir } = yield* temp;
    const runtimeHome = path.join(dir, "runtime");
    yield* fs.makeDirectory(runtimeHome);
    yield* fs.writeFileString(
      path.join(runtimeHome, ".claude.json"),
      JSON.stringify({ mcpServers: { dev: { type: "http", url: "http://localhost:3000/mcp" } } }),
    );
    const requested: Array<string> = [];
    const icons = Layer.succeed(
      McpServerIcons.McpServerIcons,
      McpServerIcons.McpServerIcons.of({
        iconFor: (url) =>
          Effect.sync(() => {
            requested.push(url);
            return undefined;
          }),
      }),
    );
    const runtime = runtimeConfig({ args: execInHome(runtimeHome) });
    const { servers } = yield* listWith(dir).pipe(
      Effect.provide(layerWith([target(runtime, "running")], icons)),
    );
    assert.deepStrictEqual(
      servers.map(({ name }) => name),
      ["dev"],
    );
    assert.deepStrictEqual(requested, []);
  }).pipe(Effect.scoped),
);

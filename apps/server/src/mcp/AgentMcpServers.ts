/**
 * Reads the MCP servers agents load from their own config files, so Settings → Tools can offer
 * to add them to T3's list. Read-only: T3 never writes a provider's config.
 */
import {
  type AgentMcpRuntime,
  type AgentMcpRuntimeNotRead,
  type AgentMcpServer,
  type AgentMcpServerSource,
  McpServerTransport,
} from "@t3tools/contracts/agentTools";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts/providerInstance";
import {
  ClaudeSettings,
  CodexSettings,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import { expandHomeVariable } from "@t3tools/provider-core/server/pathExpansion";
import { isRuntimeOnlyAgentMcpServer } from "@t3tools/shared/agentTools";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { parse as parseJsonc } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";

import { ProcessRunner } from "../processRunner.ts";
import {
  buildRuntimeExec,
  inspectRuntimeStderr,
  isRuntimeFailureExit,
  runtimeEnvironment,
} from "../projectRuntimes/runtimeExec.ts";
import { RuntimeService } from "../projectRuntimes/RuntimeService.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { isLoopbackHost } from "./mcpUpstreamDestination.ts";
import * as McpServerIcons from "./McpServerIcons.ts";

/** One server as one config file states it. */
export interface FoundMcpServer {
  readonly name: string;
  readonly transport?: McpServerTransport;
  readonly unsupported?: "sse";
  readonly valuesToEnter: ReadonlyArray<string>;
  readonly dropped: ReadonlyArray<string>;
  readonly disabled: boolean;
  /** The folder of the one project the server applies to. */
  readonly project?: string;
}

const decodeTransport = Schema.decodeUnknownOption(McpServerTransport);
// Only a plain reference, alone or after an auth scheme: a fallback (`${TOKEN:-sk-…}`) or other
// text beside it can hold the secret itself.
const REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

const headerKey = (name: string) => name.toLowerCase();

/**
 * Written values stay behind for the user to enter again; a plain reference or "" comes along.
 * A blank name would fail the whole server's decode, so it is skipped, and only the first entry
 * per `key` is kept so a discarded duplicate never asks for a value.
 */
function variables(
  record: unknown,
  valuesToEnter: Array<string>,
  label = (name: string) => name,
  key = (name: string) => name,
) {
  if (!isRecord(record)) return [];
  const seen = new Set<string>();
  return Object.entries(record).flatMap(([rawName, value]) => {
    const name = rawName.trim();
    if (name === "" || typeof value !== "string" || seen.has(key(name))) return [];
    seen.add(key(name));
    if (value === "" || REFERENCE.test(value)) return [{ name, value, sensitive: false }];
    valuesToEnter.push(label(name));
    return [{ name, value: "", sensitive: true }];
  });
}

function found(
  name: string,
  transport: unknown,
  rest: Omit<FoundMcpServer, "name" | "transport">,
): FoundMcpServer | undefined {
  if (rest.unsupported !== undefined) return { name, ...rest };
  const decoded = decodeTransport(transport);
  return Option.isSome(decoded) ? { name, transport: decoded.value, ...rest } : undefined;
}

// The `mcpServers` shape Claude, Cursor (Grok Build), GitHub Copilot, Kiro, Antigravity and fx share.
const JSON_ENTRY_KEYS = new Set([
  "type",
  "command",
  "args",
  "env",
  "url",
  "serverUrl",
  "httpUrl",
  "headers",
  "disabled",
  "enabled",
]);

function jsonEntry(name: string, entry: unknown, project?: string): FoundMcpServer | undefined {
  if (!isRecord(entry)) return undefined;
  const valuesToEnter: Array<string> = [];
  const dropped = Object.keys(entry).filter((key) => !JSON_ENTRY_KEYS.has(key));
  // As in a pasted settings.json entry: `enabled` wins over `disabled` when both are set.
  const disabled = "enabled" in entry ? entry.enabled === false : entry.disabled === true;
  const common = {
    valuesToEnter,
    dropped,
    disabled,
    ...(project === undefined ? {} : { project }),
  };
  const command = stringOf(entry.command);
  if (command !== undefined) {
    const args = Array.isArray(entry.args)
      ? entry.args.filter((arg) => typeof arg === "string")
      : [];
    return found(
      name,
      { type: "stdio", command, args, env: variables(entry.env, valuesToEnter) },
      common,
    );
  }
  const url = stringOf(entry.url) ?? stringOf(entry.serverUrl) ?? stringOf(entry.httpUrl);
  if (url === undefined) return undefined;
  if (entry.type === "sse") return found(name, undefined, { ...common, unsupported: "sse" });
  // Claude's WebSocket servers aren't HTTP ones, and T3 has no transport for them.
  if (entry.type === "ws") return undefined;
  const headers = variables(
    entry.headers,
    valuesToEnter,
    (header) => `${header} header`,
    headerKey,
  );
  return found(name, { type: "http", url, headers }, common);
}

function jsonServers(servers: unknown, project?: string): ReadonlyArray<FoundMcpServer> {
  if (!isRecord(servers)) return [];
  return Object.entries(servers).flatMap(([name, entry]) => jsonEntry(name, entry, project) ?? []);
}

/** A JSON (or JSONC) file with a top-level `mcpServers`. */
function parseMcpServersJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  return isRecord(file) ? jsonServers(file.mcpServers) : [];
}

/** Claude's `.claude.json`: user servers, then each project's own. */
export function parseClaudeJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  if (!isRecord(file)) return [];
  const projects = isRecord(file.projects) ? Object.entries(file.projects) : [];
  return [
    ...jsonServers(file.mcpServers),
    ...projects.flatMap(([folder, project]) =>
      isRecord(project) ? jsonServers(project.mcpServers, folder) : [],
    ),
  ];
}

const CODEX_ENTRY_KEYS = new Set([
  "command",
  "args",
  "env",
  "env_vars",
  "url",
  "bearer_token_env_var",
  "http_headers",
  "env_http_headers",
  "enabled",
]);

/** One entry per name, the first winning: a value written out beats one passed through. */
function firstByName<A extends { readonly name: string }>(
  entries: ReadonlyArray<A>,
  key: (name: string) => string = (name) => name,
): ReadonlyArray<A> {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const name = key(entry.name);
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

/** Codex's `config.toml` `[mcp_servers.<name>]` tables. */
export function parseCodexToml(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseToml(text);
  if (!isRecord(file) || !isRecord(file.mcp_servers)) return [];
  return Object.entries(file.mcp_servers).flatMap(([name, entry]) => {
    if (!isRecord(entry)) return [];
    const valuesToEnter: Array<string> = [];
    const common = {
      valuesToEnter,
      dropped: Object.keys(entry).filter((key) => !CODEX_ENTRY_KEYS.has(key)),
      disabled: entry.enabled === false,
    };
    // Names Codex passes through from its own environment, skipping unset ones: an empty default
    // keeps T3 from leaving the whole server out over one.
    const passedThrough = (Array.isArray(entry.env_vars) ? entry.env_vars : []).flatMap((item) => {
      // Codex also takes `{ name, source }`; T3 starts the server on its own host either way.
      const variable = (
        typeof item === "string" ? item : isRecord(item) ? stringOf(item.name) : undefined
      )?.trim();
      return variable ? [{ name: variable, value: `\${${variable}:-}` }] : [];
    });
    const command = stringOf(entry.command);
    if (command !== undefined) {
      const args = Array.isArray(entry.args)
        ? entry.args.filter((arg) => typeof arg === "string")
        : [];
      const env = firstByName([...variables(entry.env, valuesToEnter), ...passedThrough]);
      return found(name, { type: "stdio", command, args, env }, common) ?? [];
    }
    const url = stringOf(entry.url);
    if (url === undefined) return [];
    const bearer = stringOf(entry.bearer_token_env_var)?.trim();
    const headers = firstByName(
      [
        ...variables(entry.http_headers, valuesToEnter, (header) => `${header} header`, headerKey),
        ...(bearer ? [{ name: "Authorization", value: `Bearer \${${bearer}}` }] : []),
        ...(isRecord(entry.env_http_headers)
          ? Object.entries(entry.env_http_headers).flatMap(([header, variable]) => {
              const name = header.trim();
              const reference = stringOf(variable)?.trim();
              return name && reference ? [{ name, value: `\${${reference}:-}` }] : [];
            })
          : []),
      ],
      headerKey,
    );
    return found(name, { type: "http", url, headers }, common) ?? [];
  });
}

export interface ConfigFile {
  readonly agent: string;
  readonly driver: ProviderDriverKind;
  readonly path: string;
  readonly parse: (text: string) => ReadonlyArray<FoundMcpServer>;
}

export interface AgentConfigText extends ConfigFile {
  readonly text: string;
}

/** One home folder's agent configs: the host's, or one runtime's. */
export interface AgentConfigPlace {
  readonly home: string;
  readonly runtime?: AgentMcpRuntime;
  readonly files: ReadonlyArray<AgentConfigText>;
}

// `dir` is relative to the home folder; `dirVariable`, when set, replaces the whole folder.
const AGENT_CONFIG_FILES = [
  {
    agent: "Claude",
    driver: ProviderDriverKind.make("claudeAgent"),
    dirVariable: "CLAUDE_CONFIG_DIR",
    dir: "",
    file: ".claude.json",
    parse: parseClaudeJson,
  },
  {
    agent: "Codex",
    driver: ProviderDriverKind.make("codex"),
    dirVariable: "CODEX_HOME",
    dir: ".codex",
    file: "config.toml",
    parse: parseCodexToml,
  },
  {
    agent: "Grok Build",
    driver: ProviderDriverKind.make("cursor"),
    // CURSOR_CONFIG_DIR moves only Cursor's cli-config.json; it loads MCP servers from here.
    dir: ".cursor",
    file: "mcp.json",
    parse: parseMcpServersJson,
  },
  {
    agent: "GitHub Copilot",
    driver: ProviderDriverKind.make("githubCopilot"),
    dirVariable: "COPILOT_HOME",
    dir: ".copilot",
    file: "mcp-config.json",
    parse: parseMcpServersJson,
  },
  {
    agent: "Kiro",
    driver: ProviderDriverKind.make("kiro"),
    dir: ".kiro/settings",
    file: "mcp.json",
    parse: parseMcpServersJson,
  },
  {
    agent: "Antigravity",
    driver: ProviderDriverKind.make("antigravity"),
    dir: ".gemini/antigravity",
    file: "mcp_config.json",
    parse: parseMcpServersJson,
  },
  {
    agent: "fx",
    driver: ProviderDriverKind.make("fx"),
    dirVariable: "FX_HOME",
    dir: ".fx",
    file: "mcp.json",
    parse: parseMcpServersJson,
  },
] satisfies ReadonlyArray<
  Omit<ConfigFile, "path"> & { dirVariable?: string; dir: string; file: string }
>;

interface RuntimeConfigFile extends Omit<ConfigFile, "path"> {
  /** A shell word the runtime's own shell expands to the file's path. */
  readonly runtimePath: string;
}

// A runtime's agents start with its own environment, so its files follow the variables set there.
const RUNTIME_CONFIG_FILES = AGENT_CONFIG_FILES.map(
  ({ dirVariable, dir, file, ...config }): RuntimeConfigFile => {
    const runtimeDir = dir === "" ? "$HOME" : `$HOME/${dir}`;
    return {
      ...config,
      runtimePath: `${dirVariable === undefined ? runtimeDir : `\${${dirVariable}:-${runtimeDir}}`}/${file}`,
    };
  },
);

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

const enabledInstances = (
  providerInstances: ProviderInstanceConfigMap,
  driver: "claudeAgent" | "codex" | "githubCopilot",
) =>
  Object.values(providerInstances).filter(
    (instance) => instance.driver === driver && resolveProviderInstanceEnabled(instance),
  );

const configFiles = Effect.fn("AgentMcpServers.configFiles")(function* (
  providerInstances: ProviderInstanceConfigMap,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  // An instance's own environment can move its home, as it does when T3 starts the agent.
  const variable = (instance: ProviderInstanceConfig, name: string) => {
    const value = instance.environment?.findLast((entry) => entry.name === name)?.value;
    return (
      (typeof value === "string" ? expandHomeVariable(name, value, home) : env[name])?.trim() ?? ""
    );
  };
  const claudeFiles: Array<string> = [];
  for (const instance of enabledInstances(providerInstances, "claudeAgent")) {
    const config = decodeClaudeSettings(instance.config ?? {});
    if (Option.isNone(config)) continue;
    const configDir = variable(instance, "CLAUDE_CONFIG_DIR");
    // Without CLAUDE_CONFIG_DIR, Claude keeps .claude.json in the home folder, not ~/.claude.
    const folder =
      config.value.homePath.trim().length > 0 || configDir.length > 0
        ? yield* resolveClaudeHomePath(config.value, { CLAUDE_CONFIG_DIR: configDir })
        : home;
    claudeFiles.push(path.join(folder, ".claude.json"));
  }
  const codexFiles: Array<string> = [];
  for (const instance of enabledInstances(providerInstances, "codex")) {
    const config = decodeCodexSettings(instance.config ?? {});
    if (Option.isNone(config)) continue;
    const codexHome = variable(instance, "CODEX_HOME");
    // Managed Codex keeps its configured shared home and sets CODEX_HOME itself at launch.
    const settings =
      config.value.setupMode !== "managed" &&
      config.value.homePath.trim().length === 0 &&
      codexHome.length > 0
        ? { ...config.value, homePath: codexHome }
        : config.value;
    // A shadow home links the shared home's config.toml.
    const layout = yield* resolveCodexHomeLayout(settings);
    codexFiles.push(path.join(layout.sharedHomePath, "config.toml"));
  }
  const copilotHome = path.join(home, ".copilot");
  const copilotFiles = [
    env.COPILOT_HOME?.trim() || copilotHome,
    ...enabledInstances(providerInstances, "githubCopilot").map(
      (instance) => variable(instance, "COPILOT_HOME") || copilotHome,
    ),
  ].map((folder) => path.join(folder, "mcp-config.json"));
  const unique = (files: Array<string>) => [...new Set(files)];
  const instanceFiles = new Map([
    [ProviderDriverKind.make("claudeAgent"), unique(claudeFiles)],
    [ProviderDriverKind.make("codex"), unique(codexFiles)],
    [ProviderDriverKind.make("githubCopilot"), unique(copilotFiles)],
  ]);
  return AGENT_CONFIG_FILES.flatMap(({ dirVariable, dir, file, ...config }) => {
    const set = dirVariable === undefined ? undefined : env[dirVariable]?.trim();
    const hostDir = set === undefined || set.length === 0 ? path.join(home, dir) : set;
    return (instanceFiles.get(config.driver) ?? [path.join(hostDir, file)]).map(
      (hostPath): ConfigFile => ({ ...config, path: hostPath }),
    );
  });
});

/** Two files name the same server when everything T3 would save matches. */
function sameServerKey({ name, transport, unsupported }: Omit<FoundMcpServer, "disabled">) {
  if (transport === undefined) return [name, unsupported].join("\n");
  const values = transport.type === "stdio" ? transport.env : transport.headers;
  // Length-prefixed, so arguments that join to the same command line stay apart.
  const exact = (text: string) => `${text.length}:${text}`;
  return [
    name,
    transport.type,
    ...(transport.type === "stdio" ? [transport.command, ...transport.args] : [transport.url]),
    ...values.flatMap(({ name: key, value }) => [key, value]),
  ]
    .map(exact)
    .join("");
}

export class AgentMcpServers extends Context.Service<
  AgentMcpServers,
  {
    /**
     * Every server the agents' config files name. The same server in several files is listed
     * once, with each file it came from; a missing or unreadable file names none.
     */
    readonly list: Effect.Effect<{
      readonly servers: ReadonlyArray<AgentMcpServer>;
      readonly runtimesNotRead: ReadonlyArray<AgentMcpRuntimeNotRead>;
    }>;
  }
>()("t3/mcp/AgentMcpServers") {}

const RUNTIME_READ_TIMEOUT = Duration.seconds(15);
const RUNTIME_READ_MAX_BYTES = 4 * 1024 * 1024;
// Only the variables that move an agent's config folder; the full agent environment holds tokens.
const CONFIG_DIR_VARIABLES = AGENT_CONFIG_FILES.flatMap((config) =>
  "dirVariable" in config ? [config.dirVariable] : [],
);

type RuntimeTarget = Effect.Success<RuntimeService["Service"]["knownTargets"]>[number];

/**
 * A `<token> home <path>` line gives the runtime's `$HOME`, and each file follows a
 * `<token> <index> <path>` line. The token is random per read, so neither a file's own text nor
 * anything the exec client prints first can forge a delimiter.
 */
function splitRuntimeOutput(stdout: string, token: string) {
  let home = "";
  const files: Array<AgentConfigText> = [];
  let current: { config: RuntimeConfigFile; path: string; lines: Array<string> } | undefined;
  const close = () => {
    if (current !== undefined) {
      const { agent, driver, parse } = current.config;
      files.push({ agent, driver, parse, path: current.path, text: current.lines.join("\n") });
    }
    current = undefined;
  };
  for (const line of stdout.split("\n")) {
    if (line.startsWith(`${token} home `)) {
      close();
      home = line.slice(token.length + " home ".length);
    } else if (line.startsWith(`${token} `)) {
      close();
      const rest = line.slice(token.length + 1);
      const space = rest.indexOf(" ");
      const config = RUNTIME_CONFIG_FILES[Number(rest.slice(0, space))];
      if (config !== undefined && space > 0) {
        current = { config, path: rest.slice(space + 1), lines: [] };
      }
    } else {
      current?.lines.push(line);
    }
  }
  close();
  return { home, files };
}

const readRuntimePlace = Effect.fn("AgentMcpServers.readRuntime")(function* (
  runner: ProcessRunner["Service"],
  target: RuntimeTarget,
) {
  const { runtimeId, runtime, projectRoot, projectTitle } = target;
  const hostEnv = yield* HostProcess.Environment;
  const token = SecureRandom.uuidV4Unsafe();
  const script = [
    'printf "%s home %s\\n" "$1" "$HOME"',
    ...RUNTIME_CONFIG_FILES.map(
      (config, index) =>
        `f="${config.runtimePath}"; if [ -f "$f" ] && [ -r "$f" ]; then printf '%s %s %s\\n' "$1" ${index} "$f"; cat "$f" 2>/dev/null; printf '\\n'; fi`,
    ),
    "exit 0",
  ].join("\n");
  const allEnv = runtimeEnvironment({ hostEnv, runtime });
  const env = Object.fromEntries(
    CONFIG_DIR_VARIABLES.flatMap((name) => (name in allEnv ? [[name, allEnv[name]!]] : [])),
  );
  const failed = (detail: { code?: number | null; timedOut?: boolean }) =>
    Effect.logDebug("Reading a runtime's agent configs failed", { runtimeId, ...detail }).pipe(
      Effect.as(undefined),
    );
  const exec = yield* Effect.try({
    try: () =>
      buildRuntimeExec({
        runtime,
        projectRoot,
        command: "sh",
        args: ["-c", script, "t3-agent-configs", token],
        env,
        tty: false,
      }),
    catch: () => "exec-build-failed" as const,
  }).pipe(Effect.option);
  if (Option.isNone(exec)) return yield* failed({});
  const result = yield* runner
    .run({
      command: exec.value.command,
      args: exec.value.args,
      ...(exec.value.stdinPreamble === undefined ? {} : { stdin: exec.value.stdinPreamble }),
      ...(exec.value.clientEnv === undefined
        ? {}
        : { env: { ...exec.value.clientEnv }, extendEnv: true }),
      timeout: RUNTIME_READ_TIMEOUT,
      timeoutBehavior: "timedOutResult",
      maxOutputBytes: RUNTIME_READ_MAX_BYTES,
      outputMode: "truncate",
    })
    .pipe(Effect.option);
  if (Option.isNone(result)) return yield* failed({});
  const { code, timedOut, stdoutTruncated, stdout, stderr } = result.value;
  if (
    timedOut ||
    stdoutTruncated ||
    code !== 0 ||
    isRuntimeFailureExit(runtime, code, inspectRuntimeStderr(stderr, exec.value.execId).markerSeen)
  ) {
    return yield* failed({ code, timedOut });
  }
  const { home, files } = splitRuntimeOutput(stdout, token);
  if (home.length === 0) return yield* failed({ code });
  return {
    home,
    runtime: { id: runtimeId, displayName: runtime.displayName, projectTitle },
    files,
  } satisfies AgentConfigPlace;
});

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner;
  const runtimes = yield* RuntimeService;
  const icons = yield* Effect.serviceOption(McpServerIcons.McpServerIcons);
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const list = Effect.fn("AgentMcpServers.list")(function* () {
    // The instances the registry runs, project-enabled ones included. Unreadable settings name
    // no Claude or Codex instance, so no file of theirs is offered.
    const providerInstances = yield* serverSettings.getSettings.pipe(
      Effect.map(deriveProviderInstanceConfigMap),
      Effect.orElseSucceed((): ProviderInstanceConfigMap => ({})),
    );
    const targets = yield* runtimes.knownTargets;
    const running = targets.filter((target) => target.state === "running");
    const [host, places] = yield* Effect.all(
      [
        readHostPlace(fs, providerInstances),
        Effect.forEach(running, (target) => readRuntimePlace(runner, target), { concurrency: 4 }),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.provideService(Path.Path, path));
    const servers = mergeAgentMcpServers([host, ...places.filter((place) => place !== undefined)]);
    const failedReads = new Set(running.filter((_, index) => places[index] === undefined));
    return {
      servers: Option.isSome(icons) ? yield* withIcons(servers, icons.value) : servers,
      runtimesNotRead: targets.flatMap((target) => {
        const { runtimeId, runtime, projectTitle, state } = target;
        if (state === "running" && !failedReads.has(target)) return [];
        return [
          {
            id: runtimeId,
            displayName: runtime.displayName,
            projectTitle,
            reason: state === "running" ? "failed" : "notRunning",
          } as const,
        ];
      }),
    };
  });
  return AgentMcpServers.of({ list: list() });
});

export const layer = Layer.effect(AgentMcpServers, make);

const readHostPlace = Effect.fn("AgentMcpServers.readHostPlace")(function* (
  fs: FileSystem.FileSystem,
  providerInstances: ProviderInstanceConfigMap,
) {
  const home = yield* HostProcess.HomeDirectory;
<<<<<<< HEAD
  const files: Array<AgentConfigText> = [];
  for (const config of yield* configFiles(providerInstances)) {
    const text = yield* fs.readFileString(config.path).pipe(Effect.option);
    if (Option.isSome(text)) files.push({ ...config, text: text.value });
  }
  return { home, files } satisfies AgentConfigPlace;
});

function tilde(home: string, file: string) {
  return file === home || file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
}

function foundIn(config: AgentConfigText): ReadonlyArray<FoundMcpServer> {
  // A file the agent itself couldn't read either names nothing worth offering.
  try {
    return config.parse(config.text);
  } catch {
    return [];
  }
}

export function mergeAgentMcpServers(
  places: ReadonlyArray<AgentConfigPlace>,
): ReadonlyArray<AgentMcpServer> {
=======
  const tilde = (file: string) => {
    const relative = workspaceRelativeFilePath(file, home);
    if (relative === null) return file;
    return relative === "." ? "~" : `~/${relative}`;
  };
>>>>>>> refs/upstream-tags/v0.1.19-nightly.20261228.6939^{commit}
  const merged = new Map<
    string,
    {
      server: AgentMcpServer;
      sources: Array<AgentMcpServerSource>;
      dropped: Array<string>;
    }
  >();
  for (const place of places) {
    for (const config of place.files) {
      for (const { project, disabled, ...server } of foundIn(config)) {
        const source: AgentMcpServerSource = {
          agent: config.agent,
          driver: config.driver,
          file: tilde(place.home, config.path),
          ...(project === undefined ? {} : { project: tilde(place.home, project) }),
          ...(disabled ? { disabled } : {}),
          ...(place.runtime === undefined ? {} : { runtime: place.runtime }),
        };
        const key = sameServerKey(server);
        const existing = merged.get(key);
        if (existing === undefined) {
          const sources = [source];
          const dropped = [...server.dropped];
          merged.set(key, { server: { ...server, sources, dropped }, sources, dropped });
        } else {
          existing.sources.push(source);
          // Every file's settings T3 leaves out are named, not just the first's.
          for (const setting of server.dropped) {
            if (!existing.dropped.includes(setting)) existing.dropped.push(setting);
          }
        }
      }
    }
  }
  return [...merged.values()].map(({ server }) => server);
}

// Loopback in a runtime means its container, so the host would fetch an unrelated favicon.
function isRuntimeLoopback(server: AgentMcpServer, url: string): boolean {
  return (
    isRuntimeOnlyAgentMcpServer(server) &&
    URL.canParse(url) &&
    isLoopbackHost(new URL(url).hostname)
  );
}

export const withIcons = (
  servers: ReadonlyArray<AgentMcpServer>,
  icons: McpServerIcons.McpServerIcons["Service"],
): Effect.Effect<ReadonlyArray<AgentMcpServer>> =>
  Effect.forEach(
    servers,
    (server) =>
      server.transport?.type !== "http" || isRuntimeLoopback(server, server.transport.url)
        ? Effect.succeed(server)
        : icons
            .iconFor(server.transport.url)
            .pipe(Effect.map((icon) => (icon === undefined ? server : { ...server, icon }))),
    { concurrency: 4 },
  );

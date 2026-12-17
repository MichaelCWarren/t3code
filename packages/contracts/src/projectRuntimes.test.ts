import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ProjectId } from "./baseSchemas.ts";
import { AuthProvidersManageScope, AuthSettingsWriteScope } from "./auth.ts";
import { PROJECT_RUNTIME_PRESETS } from "./projectRuntimePresets.ts";
import {
  invalidProjectRuntimeIds,
  PROJECT_RUNTIME_HOST_COMMAND_DEFAULT_TIMEOUT_SECONDS,
  PROJECT_RUNTIME_HOST_COMMAND_MAX_TIMEOUT_SECONDS,
  PROJECT_RUNTIME_MIN_REFRESH_SECONDS,
  ProjectRuntimeConfig,
  type ProjectRuntimeId,
} from "./projectRuntimes.ts";
import {
  RUNTIME_DROP_PATHS_MAX,
  RuntimeDropPathsInput,
  RuntimeMissingError,
  RuntimePathCheckError,
  RuntimeStartNotApprovedError,
} from "./projectRuntimeState.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForServerSettingsPatch,
  ServerSettings,
} from "./settings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeRuntimeConfig = Schema.decodeUnknownSync(ProjectRuntimeConfig);
const encodeRuntimeConfig = Schema.encodeSync(ProjectRuntimeConfig);
const encodeServerSettingsJson = Schema.encodeSync(Schema.toCodecJson(ServerSettings));

const runtimeId = (id: string) => id as ProjectRuntimeId;
const devPreset = PROJECT_RUNTIME_PRESETS.find((preset) => preset.id === "dev")!;

const withRuntimes = {
  enableAgentBrowserAccess: true,
  runtimes: {
    dev: devPreset.runtime,
    broken: { displayName: "x" },
    auto: devPreset.runtime,
  },
};

describe("ServerSettings runtimes", () => {
  it("keeps valid runtimes and drops broken or reserved entries without failing the decode", () => {
    const decoded = decodeServerSettings(withRuntimes);

    expect(Object.keys(decoded.runtimes ?? {})).toEqual(["dev"]);
    expect(decoded.enableAgentBrowserAccess).toBe(true);
  });

  it("encodes the defaults without a runtimes or runIn key", () => {
    const encoded = encodeServerSettingsJson(DEFAULT_SERVER_SETTINGS) as Record<string, unknown>;

    expect(encoded).not.toHaveProperty("runtimes");
    expect(encoded).not.toHaveProperty("runIn");
  });

  it("lists the runtime ids a decode would drop", () => {
    expect(invalidProjectRuntimeIds(withRuntimes)).toEqual(["broken", "auto"]);
    expect(invalidProjectRuntimeIds({ enableAgentBrowserAccess: true })).toEqual([]);
  });

  it("keeps host commands unchanged through the decode", () => {
    const hostCommands = {
      "release-mac": { label: "Release", args: ["./release.sh", "{cwd}"], timeoutSeconds: 2700 },
    };
    const decoded = decodeServerSettings({
      runtimes: { dev: { ...devPreset.runtime, hostCommands } },
    });

    expect(decoded.runtimes?.[runtimeId("dev")]?.hostCommands).toEqual(hostCommands);
    expect(PROJECT_RUNTIME_HOST_COMMAND_DEFAULT_TIMEOUT_SECONDS).toBe(600);
    expect(PROJECT_RUNTIME_HOST_COMMAND_MAX_TIMEOUT_SECONDS).toBe(3600);
  });

  it.each([
    ["a timeout over the maximum", { ok: { label: "L", args: ["x"], timeoutSeconds: 3601 } }],
    ["a zero timeout", { ok: { label: "L", args: ["x"], timeoutSeconds: 0 } }],
    ["empty args", { ok: { label: "L", args: [] } }],
    ["an empty label", { ok: { label: "", args: ["x"] } }],
    ["a key that is not a slug", { "1bad": { label: "L", args: ["x"] } }],
  ])("drops only the runtime whose host command has %s", (_name, hostCommands) => {
    const settings = {
      runtimes: {
        bad: { ...devPreset.runtime, hostCommands },
        good: devPreset.runtime,
      },
    };

    expect(invalidProjectRuntimeIds(settings)).toEqual(["bad"]);
    expect(Object.keys(decodeServerSettings(settings).runtimes ?? {})).toEqual(["good"]);
  });
});

describe("PROJECT_RUNTIME_PRESETS", () => {
  it.each(PROJECT_RUNTIME_PRESETS)("round-trips the $id preset", ({ runtime }) => {
    expect(encodeRuntimeConfig(decodeRuntimeConfig(runtime))).toEqual(runtime);
  });

  it("verifies and sets a failure exit code only for dev", () => {
    expect(
      PROJECT_RUNTIME_PRESETS.filter((preset) => preset.verified).map((preset) => preset.id),
    ).toEqual(["dev"]);
    expect(
      PROJECT_RUNTIME_PRESETS.filter(
        (preset) => preset.runtime.exec.failureExitCode !== undefined,
      ).map((preset) => [preset.id, preset.runtime.exec.failureExitCode]),
    ).toEqual([["dev", 125]]);
  });

  it("cancels dev usher rows through usherd on the host", () => {
    const cancel = devPreset.runtime.panels?.[0]?.actions?.cancel;

    expect(cancel?.args).toEqual(["usherd", "cancel", "{rowId}", "--note", "Cancelled from T3"]);
    expect(cancel?.runIn).toBe("host");
    expect(cancel?.destructive).toBe(true);
  });

  it("rejects a running pattern that is not a regular expression", () => {
    expect(() =>
      decodeRuntimeConfig({
        ...devPreset.runtime,
        status: { ...devPreset.runtime.status, runningPattern: "(" },
      }),
    ).toThrow();
  });
});

describe("panel refresh floor", () => {
  const panel = devPreset.runtime.panels![0]!;
  const withRefresh = (refreshSeconds: number) => ({
    ...devPreset.runtime,
    panels: [{ ...panel, refreshSeconds }],
  });

  it("raises a saved refresh below the floor instead of dropping the runtime", () => {
    const settings = { runtimes: { dev: withRefresh(1) } };
    const decoded = decodeServerSettings(settings);

    expect(Object.keys(decoded.runtimes ?? {})).toEqual(["dev"]);
    expect(decoded.runtimes?.[runtimeId("dev")]?.panels?.[0]?.refreshSeconds).toBe(
      PROJECT_RUNTIME_MIN_REFRESH_SECONDS,
    );
    expect(invalidProjectRuntimeIds(settings)).toEqual([]);
  });

  it("refuses a config built with a refresh below the floor", () => {
    expect(() => decodeRuntimeConfig(withRefresh(1))).toThrow();
    expect(() => decodeRuntimeConfig(withRefresh(2))).not.toThrow();
  });
});

describe("requiredScopesForServerSettingsPatch", () => {
  it("asks for the providers scope when runtimes change", () => {
    expect(
      requiredScopesForServerSettingsPatch({ runtimes: { [runtimeId("dev")]: null } }),
    ).toContain(AuthProvidersManageScope);
  });

  it("asks only for the settings scope when runIn changes", () => {
    expect(requiredScopesForServerSettingsPatch({ runIn: "host" })).toEqual([
      AuthSettingsWriteScope,
    ]);
  });
});

describe("runtime error text", () => {
  const projectId = ProjectId.make("project-a");
  const webOnlyUi = /thread details|Runtime tab|Settings →/;

  it("tells a path problem's fix without naming web-only UI", () => {
    const { message } = new RuntimePathCheckError({
      runtimeId: "dev",
      displayName: "Devcontainer (dev)",
      projectName: "app",
      hostLabel: "Host",
      problems: [
        {
          label: "project",
          hostPath: "/host/app",
          runtimePath: "/work/app",
          problem: "not-shared",
        },
      ],
    });
    expect(message).not.toMatch(webOnlyUi);
    expect(message).toContain("path map entry");
  });

  it("tells a missing runtime's fix without naming web-only UI", () => {
    const { message } = new RuntimeMissingError({ projectId, runtimeId: "dev" });
    expect(message).not.toMatch(webOnlyUi);
    expect(message).toContain("Host");
  });

  it("tells an unapproved start's fix without naming web-only UI", () => {
    const { message } = new RuntimeStartNotApprovedError({
      projectId,
      runtimeId: "dev",
      displayName: "Devcontainer (dev)",
    });
    expect(message).not.toMatch(webOnlyUi);
    expect(message).toContain("send a message");
  });
});

describe("RuntimeDropPathsInput", () => {
  const decode = Schema.decodeUnknownSync(RuntimeDropPathsInput);
  const input = (paths: ReadonlyArray<string>) => ({
    projectId: "project-a",
    threadId: "thread-a",
    paths,
  });

  it("accepts an absolute POSIX path", () => {
    expect(decode(input(["/Users/me/a b.txt"])).paths).toEqual(["/Users/me/a b.txt"]);
  });

  it.each([
    ["relative", ["relative/x"]],
    ["network", ["//server/share/x"]],
    ["NUL", ["/a\0b"]],
    ["empty list", []],
    ["too many", Array.from({ length: RUNTIME_DROP_PATHS_MAX + 1 }, () => "/a")],
  ])("rejects %s paths", (_name, paths) => {
    expect(() => decode(input(paths))).toThrow();
  });
});

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_RUNTIME_PRESETS,
  type ProjectRuntimePreset,
} from "@t3tools/contracts/projectRuntimePresets";
import type { ProjectRuntimeConfig } from "@t3tools/contracts/projectRuntimes";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import {
  argLinesFromText,
  draftFromRuntime,
  newHostCommandDraft,
  newPanelActionDraft,
  newPanelDraft,
  newPathMapRowDraft,
  resolveProjectRunIn,
  runInPresentation,
  runtimeEntries,
  runtimeFromAddDraft,
  runtimeFromDraft,
  type ProjectRuntimeDraft,
} from "./ProjectRuntimesSettings.logic";

const preset = (id: string): ProjectRuntimePreset =>
  PROJECT_RUNTIME_PRESETS.find((candidate) => candidate.id === id)!;

const devDraft = () => draftFromRuntime(preset("dev").runtime);

const issuesOf = (draft: ProjectRuntimeDraft) => {
  const result = runtimeFromDraft(draft);
  if (!Result.isFailure(result)) throw new Error("Expected the draft to be rejected.");
  return result.failure;
};

describe("runtimeFromDraft", () => {
  it.each(PROJECT_RUNTIME_PRESETS.map((entry) => [entry.id, entry.runtime] as const))(
    "round-trips the %s preset exactly",
    (_id, runtime: ProjectRuntimeConfig) => {
      expect(runtimeFromDraft(draftFromRuntime(runtime))).toEqual(Result.succeed(runtime));
    },
  );

  it("keeps the ports command and its timeout", () => {
    const ports = { args: ["docker", "port", "{name}"], timeoutSeconds: 20 } as const;
    const result = runtimeFromDraft(draftFromRuntime({ ...preset("docker").runtime, ports }));
    expect(Result.isSuccess(result) && result.success.ports).toEqual(ports);
  });

  it("omits ports when the draft has no ports arguments", () => {
    const result = runtimeFromDraft({
      ...draftFromRuntime(preset("docker").runtime),
      portsArgs: "",
    });
    expect(Result.isSuccess(result) && "ports" in result.success).toBe(false);
  });

  it("rejects a ports timeout without arguments", () => {
    const issues = issuesOf({
      ...draftFromRuntime(preset("docker").runtime),
      portsArgs: "",
      portsTimeoutSeconds: "20",
    });
    expect(Object.keys(issues)).toEqual(["ports.timeoutSeconds"]);
    expect(issues["ports.timeoutSeconds"]).toBe("Add ports arguments, or clear the timeout.");
  });

  it("keeps an unset field unset and an explicitly empty one empty", () => {
    const bare = runtimeFromDraft(draftFromRuntime(preset("docker").runtime));
    expect(Result.isSuccess(bare) && "routes" in bare.success).toBe(false);

    const empty = runtimeFromDraft({ ...devDraft(), pathMap: [], env: "" });
    expect(Result.isSuccess(empty) && [empty.success.pathMap, empty.success.env]).toEqual([[], {}]);
  });

  it("keeps argument lines verbatim and drops only blank lines", () => {
    expect(argLinesFromText("dev\n\nexec\n -- \n")).toEqual(["dev", "exec", " -- "]);
    const result = runtimeFromDraft({ ...devDraft(), execArgs: "dev\n\nexec\n -- \n" });
    expect(Result.isSuccess(result) && result.success.exec.args).toEqual(["dev", "exec", " -- "]);
  });

  it("reports one issue for each field that blocks saving", () => {
    const panel = { ...newPanelDraft(), id: "logs", title: "Logs", args: "tail" };
    const issues = issuesOf({
      ...devDraft(),
      execArgs: "",
      statusRunningPattern: "(",
      pathMap: [
        { ...newPathMapRowDraft(), hostPath: "/a", runtimePath: "/a" },
        { ...newPathMapRowDraft(), hostPath: "/a/b", runtimePath: "/c" },
      ],
      panels: [panel, { ...panel }],
      startTimeoutSeconds: "soon",
      env: "NO_EQUALS_SIGN",
    });
    expect(Object.keys(issues).toSorted()).toEqual([
      "env",
      "exec.args",
      "panels.1.id",
      "pathMap",
      "start.timeoutSeconds",
      "status.runningPattern",
    ]);
  });

  it("round-trips host commands exactly", () => {
    const runtime: ProjectRuntimeConfig = {
      ...preset("dev").runtime,
      hostCommands: {
        a: { label: "A", args: ["x", " y "] },
        b: { label: "B", args: ["z"], timeoutSeconds: 60 },
      },
    };
    const result = runtimeFromDraft(draftFromRuntime(runtime));

    expect(result).toEqual(Result.succeed(runtime));
    expect(Result.isSuccess(result) && Object.keys(result.success.hostCommands ?? {})).toEqual([
      "a",
      "b",
    ]);
    expect(Result.isSuccess(result) && "timeoutSeconds" in result.success.hostCommands!.a!).toBe(
      false,
    );
  });

  it("saves no hostCommands key when the list is empty", () => {
    const result = runtimeFromDraft(devDraft());
    expect(Result.isSuccess(result) && "hostCommands" in result.success).toBe(false);
  });

  it("reports host command issues by row", () => {
    const row = { ...newHostCommandDraft(), id: "release", label: "Release", args: "run" };
    const issues = issuesOf({
      ...devDraft(),
      hostCommands: [
        row,
        { ...row },
        { ...newHostCommandDraft(), id: "other", timeoutSeconds: "3601" },
      ],
    });
    expect(Object.keys(issues).toSorted()).toEqual([
      "hostCommands.1.id",
      "hostCommands.2.args",
      "hostCommands.2.label",
      "hostCommands.2.timeoutSeconds",
    ]);
  });

  it("rejects duplicate action ids within a panel and a fractional exit code", () => {
    const action = { ...newPanelActionDraft(), id: "restart", label: "Restart", args: "restart" };
    const issues = issuesOf({
      ...devDraft(),
      execFailureExitCode: "1.5",
      panels: [
        {
          ...newPanelDraft(),
          id: "main",
          title: "Main",
          args: "ps",
          actions: [action, { ...action }],
        },
      ],
    });
    expect(Object.keys(issues).toSorted()).toEqual([
      "exec.failureExitCode",
      "panels.0.actions.1.id",
    ]);
  });
});

describe("panel refresh interval", () => {
  const withRefresh = (refreshSeconds: string) => ({
    ...devDraft(),
    panels: [{ ...newPanelDraft(), id: "main", title: "Main", args: "ps", refreshSeconds }],
  });

  it("refuses 1 second and saves 2", () => {
    expect(Object.keys(issuesOf(withRefresh("1")))).toEqual(["panels.0.refreshSeconds"]);
    const saved = runtimeFromDraft(withRefresh("2"));
    expect(Result.isSuccess(saved) && saved.success.panels?.[0]?.refreshSeconds).toBe(2);
  });
});

describe("runtimeFromAddDraft", () => {
  const dev = preset("dev");

  it("derives the id from the name and saves the preset under that name", () => {
    expect(runtimeFromAddDraft({ name: " My Box ", preset: dev }, new Set())).toEqual(
      Result.succeed({ id: "my-box", config: { ...dev.runtime, displayName: "My Box" } }),
    );
  });

  it("folds accents when deriving the id", () => {
    const result = runtimeFromAddDraft({ name: "Café Dev", preset: dev }, new Set());
    expect(Result.isSuccess(result) && result.success.id).toBe("cafe-dev");
  });

  it("never produces a reserved id and falls back to the preset id", () => {
    for (const name of ["Auto", "host", "容器"]) {
      const result = runtimeFromAddDraft({ name, preset: dev }, new Set());
      expect(Result.isSuccess(result) && result.success.id).toBe("dev");
    }
  });

  it("takes the next free fallback id when the preset id is taken", () => {
    const result = runtimeFromAddDraft({ name: "Auto", preset: dev }, new Set(["dev", "dev-2"]));
    expect(Result.isSuccess(result) && result.success.id).toBe("dev-3");
  });

  it("rejects a name whose id is taken", () => {
    const result = runtimeFromAddDraft({ name: "Dev", preset: dev }, new Set(["dev"]));
    expect(Result.isFailure(result) && result.failure.name).toBe(
      "A runtime with this name exists.",
    );
  });
});

describe("runInPresentation", () => {
  const dev = preset("dev").runtime;
  const runtimes = { dev };
  const base = { value: "auto", runtimes, environmentLabel: "Box" };

  it("names what Auto picked and where", () => {
    const { options, status } = runInPresentation({
      ...base,
      detect: { _tag: "Matched", runtimeId: "dev" as never, detectPath: "/p/.devcontainer" },
    });
    expect(options.map((option) => option.label)).toEqual([
      "Auto · " + dev.displayName,
      "Host",
      dev.displayName,
    ]);
    expect(status).toEqual({ kind: "picked", text: "Picked by Auto (/p/.devcontainer)" });
  });

  it("says Auto runs on the host when nothing matched", () => {
    const { options, status } = runInPresentation({ ...base, detect: { _tag: "NoMatch" } });
    expect(options[0]?.label).toBe("Auto · Host");
    expect(status).toEqual({
      kind: "host",
      text: "No runtime matched, so it runs on the host.",
    });
  });

  it("shows a bare Auto and no status while detect is pending", () => {
    const { options, status } = runInPresentation({ ...base, detect: { _tag: "Pending" } });
    expect(options[0]?.label).toBe("Auto");
    expect(status).toBeNull();
  });

  it("says so when the check failed", () => {
    expect(runInPresentation({ ...base, detect: { _tag: "Failed" } }).status?.kind).toBe("failed");
  });

  it("keeps a missing runtime selectable and explains it", () => {
    const { options, status } = runInPresentation({
      ...base,
      value: "gone",
      detect: { _tag: "NoMatch" },
    });
    expect(options.at(-1)).toEqual({ value: "gone", label: "gone (not configured)" });
    expect(status).toEqual({
      kind: "missing",
      text: "No runtime named gone on Box. Add it in Settings → Runtimes.",
    });
  });
});

describe("runtimeEntries", () => {
  it("keeps settings order so the list reads in the order Auto tries", () => {
    const runtime = (displayName: string): ProjectRuntimeConfig => ({
      ...preset("dev").runtime,
      displayName,
    });
    const entries = runtimeEntries({ zeta: runtime("Zulu"), alpha: runtime("Alpha") });
    expect(entries.map(([id]) => id)).toEqual(["zeta", "alpha"]);
  });
});

describe("resolveProjectRunIn", () => {
  const projectId = ProjectId.make("project-1");
  const settings = (runIn: string | null, override?: string) =>
    ({
      runIn,
      projectSettingsOverrides: override === undefined ? {} : { [projectId]: { runIn: override } },
    }) as Parameters<typeof resolveProjectRunIn>[0];

  it("falls back to the project's t3.json before Auto", () => {
    expect(resolveProjectRunIn(settings(null), projectId, { runIn: "dev" })).toEqual({
      value: "dev",
      inheritedValue: "dev",
      source: "t3.json",
    });
    expect(resolveProjectRunIn(settings(null), projectId, null).value).toBe("auto");
  });

  it("lets settings and then the project override beat t3.json", () => {
    expect(resolveProjectRunIn(settings("host"), projectId, { runIn: "dev" }).value).toBe("host");
    expect(resolveProjectRunIn(settings("host", "other"), projectId, { runIn: "dev" })).toEqual({
      value: "other",
      inheritedValue: "host",
      source: "project",
    });
  });
});

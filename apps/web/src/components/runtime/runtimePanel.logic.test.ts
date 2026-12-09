import {
  ProjectId,
  RuntimePanelError,
  ThreadId,
  type ProjectRuntimeId,
  type ProjectRuntimePanelAction,
  type RuntimePanelResult,
  type RuntimePanelRow,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  filterResultForThread,
  formatSummaryValue,
  hasThreadRows,
  panelActionConfirm,
  rowTimeSource,
  runtimeLifecycleAction,
  runtimePanelActionInput,
  runtimePanelErrorText,
  runtimeServerLink,
  summaryFill,
  uniqueKeys,
  threadDetailsQueueCounts,
  threadQueueCount,
} from "./runtimePanel.logic";

const row = (overrides: Partial<RuntimePanelRow> = {}): RuntimePanelRow => ({
  id: "job-1",
  label: "Job",
  state: "ok",
  ...overrides,
});

const resultOf = (...rows: ReadonlyArray<RuntimePanelRow>): RuntimePanelResult => ({
  summary: [],
  sections: [{ id: "jobs", title: "Jobs", rows }],
});

describe("rowTimeSource", () => {
  it("uses the estimate for a queued row", () => {
    expect(rowTimeSource(row({ state: "queued", estimateSeconds: 30 }))).toEqual({
      kind: "estimate",
      seconds: 30,
    });
  });

  it("uses elapsed time since startedAt for a running row", () => {
    expect(rowTimeSource(row({ state: "running", startedAt: "2026-12-07T20:00:00.000Z" }))).toEqual(
      { kind: "elapsed", since: "2026-12-07T20:00:00.000Z" },
    );
  });

  it("uses endedAt for a finished row", () => {
    expect(
      rowTimeSource(
        row({
          state: "ok",
          startedAt: "2026-12-07T20:00:00.000Z",
          endedAt: "2026-12-07T20:01:00.000Z",
        }),
      ),
    ).toEqual({ kind: "ago", at: "2026-12-07T20:01:00.000Z" });
  });

  it("does not show elapsed time for a queued row without an estimate", () => {
    expect(
      rowTimeSource(row({ state: "queued", startedAt: "2026-12-07T20:00:00.000Z" })),
    ).toBeNull();
  });
});

describe("thread filtering", () => {
  it("offers the toggle only when some row has a threadId", () => {
    expect(hasThreadRows(resultOf(row(), row({ id: "b" })))).toBe(false);
    expect(hasThreadRows(resultOf(row(), row({ id: "b", threadId: "t1" })))).toBe(true);
  });

  it("keeps only the rows of the thread and drops rows without a threadId", () => {
    const filtered = filterResultForThread(
      resultOf(row({ id: "mine", threadId: "t1" }), row({ id: "other", threadId: "t2" }), row()),
      "t1",
    );
    expect(filtered.empty).toBe(false);
    expect(filtered.sections.map((section) => section.rows.map((entry) => entry.id))).toEqual([
      ["mine"],
    ]);
  });

  it("is empty when no row matches", () => {
    const filtered = filterResultForThread(resultOf(row({ threadId: "t2" }), row()), "t1");
    expect(filtered.empty).toBe(true);
    expect(filtered.sections).toEqual([]);
  });

  it("returns every row for All", () => {
    const result = resultOf(row({ threadId: "t2" }), row({ id: "b" }));
    expect(filterResultForThread(result, null)).toEqual({
      sections: result.sections,
      empty: false,
    });
  });
});

describe("summary meter", () => {
  const item = (value: number | string, max?: number, unit?: string) => ({
    label: "Pool",
    value,
    state: "ok" as const,
    ...(max === undefined ? {} : { max }),
    ...(unit === undefined ? {} : { unit }),
  });

  it("clamps the fill to 0..100", () => {
    expect(summaryFill(item(8, 16))).toBe(50);
    expect(summaryFill(item(32, 16))).toBe(100);
    expect(summaryFill(item(-4, 16))).toBe(0);
  });

  it("has no fill without max or for a string value", () => {
    expect(summaryFill(item(8))).toBeNull();
    expect(summaryFill(item("21.5 GB", 16))).toBeNull();
  });

  it("formats the value with and without max", () => {
    expect(formatSummaryValue(item(5.23, 16, "GB"))).toBe("5.2 / 16 GB");
    expect(formatSummaryValue(item(5.23, undefined, "GB"))).toBe("5.2 GB");
    expect(formatSummaryValue(item("21.5 GB"))).toBe("21.5 GB");
  });
});

describe("runtimePanelActionInput", () => {
  it("carries the thread even when the subscription input has none", () => {
    const subscription = {
      projectId: ProjectId.make("project-a"),
      runtimeId: "dev" as ProjectRuntimeId,
      panelId: "usher",
    };
    expect(
      runtimePanelActionInput(subscription, {
        threadId: ThreadId.make("thread-a"),
        sectionId: "jobs",
        rowId: "job-1",
        actionId: "cancel",
      }),
    ).toEqual({
      ...subscription,
      threadId: "thread-a",
      sectionId: "jobs",
      rowId: "job-1",
      actionId: "cancel",
    });
  });
});

describe("runtimeLifecycleAction", () => {
  const config = (stop?: boolean) => (stop === true ? { stop: { args: ["stop"] } } : {}) as never;

  it("offers Start for a stopped runtime", () => {
    expect(runtimeLifecycleAction({ state: "stopped", config: config() })).toBe("start");
  });

  it("offers Retry for a failed runtime that has a config", () => {
    expect(runtimeLifecycleAction({ state: "error", config: config() })).toBe("retry");
  });

  it("offers nothing for a missing runtime", () => {
    expect(runtimeLifecycleAction({ state: "error", config: undefined })).toBeNull();
  });

  it("offers Stop only when the runtime has a stop command", () => {
    expect(runtimeLifecycleAction({ state: "running", config: config(true) })).toBe("stop");
    expect(runtimeLifecycleAction({ state: "running", config: config() })).toBeNull();
  });

  it("shows starting while it starts", () => {
    expect(runtimeLifecycleAction({ state: "starting", config: config() })).toBe("starting");
  });
});

describe("panelActionConfirm", () => {
  const base = {
    row: row({ id: "job-7", label: "Build 7" }),
    sectionId: "jobs",
    threadId: ThreadId.make("thread-a"),
    runtimeId: "dev" as ProjectRuntimeId,
    workspaceRoot: "/host/proj",
    worktreePath: "/host/proj-wt" as string | null,
    pathMap: [{ hostPath: "/host", runtimePath: "/work" }],
  };
  const action = (overrides: Partial<ProjectRuntimePanelAction>): ProjectRuntimePanelAction => ({
    label: "Cancel",
    args: ["cancel"],
    runIn: "runtime",
    ...overrides,
  });

  it("expands every placeholder in the confirm and the args", () => {
    const result = panelActionConfirm({
      ...base,
      action: action({
        confirm: "Cancel {rowLabel} ({rowId}) in {sectionId} of {name} on {runtimeId}?",
        args: ["cancel", "{rowId}", "{sectionId}", "{threadId}", "{runtimeId}", "{projectRoot}"],
      }),
    });
    expect(result).toEqual({
      question: "Cancel Build 7 (job-7) in jobs of proj on dev?",
      command: "cancel job-7 jobs thread-a dev /host/proj",
    });
  });

  it("maps the worktree through the path map for runIn runtime", () => {
    expect(panelActionConfirm({ ...base, action: action({ args: ["{cwd}"] }) }).command).toBe(
      "/work/proj-wt",
    );
  });

  it("leaves the worktree unmapped for runIn host", () => {
    expect(
      panelActionConfirm({ ...base, action: action({ runIn: "host", args: ["{cwd}"] }) }).command,
    ).toBe("/host/proj-wt");
  });

  it("uses the workspace root when there is no worktree", () => {
    expect(
      panelActionConfirm({
        ...base,
        worktreePath: null,
        action: action({ runIn: "host", args: ["{cwd}"] }),
      }).command,
    ).toBe("/host/proj");
  });

  it("gives no question and the raw command when a placeholder can't be filled", () => {
    expect(
      panelActionConfirm({
        ...base,
        action: action({ confirm: "Cancel {hostPath}?", args: ["go", "{hostPath}"] }),
      }),
    ).toEqual({ question: null, command: "go {hostPath}" });
  });

  it("gives no question without a confirm", () => {
    expect(panelActionConfirm({ ...base, action: action({}) }).question).toBeNull();
  });

  it("quotes an arg with whitespace", () => {
    expect(
      panelActionConfirm({
        ...base,
        action: action({ args: ["say", "{rowLabel}", "plain"] }),
      }).command,
    ).toBe('say "Build 7" plain');
  });
});

describe("uniqueKeys", () => {
  it("keeps the first id and suffixes later duplicates", () => {
    const keys = uniqueKeys(["a", "b", "a", "a"]);
    expect(keys).toEqual(["a", "b", "a#2", "a#3"]);
    expect(new Set(keys).size).toBe(4);
  });

  it("doesn't collide with an id that looks like a suffixed key", () => {
    const keys = uniqueKeys(["a", "a", "a#2"]);
    expect(new Set(keys).size).toBe(3);
    expect(keys[0]).toBe("a");
  });
});

describe("runtimeServerLink", () => {
  const server = (url?: string) => ({
    port: 3000,
    url: "http://localhost:3000",
    ...(url === undefined
      ? { runtime: null }
      : {
          runtime: {
            projectId: ProjectId.make("project-a"),
            runtimeId: "dev" as ProjectRuntimeId,
            url,
          },
        }),
  });

  it("opens the runtime's own address on the same machine", () => {
    expect(runtimeServerLink(server("https://app.test"), true)).toEqual({
      label: "app.test",
      target: { kind: "external", href: "https://app.test" },
    });
  });

  it("falls back to the loopback url on the same machine", () => {
    expect(runtimeServerLink(server(), true)).toEqual({
      label: "localhost:3000",
      target: { kind: "external", href: "http://localhost:3000" },
    });
  });

  it("opens the preview, never the .test name, from another machine", () => {
    expect(runtimeServerLink(server("https://app.test"), false)).toEqual({
      label: "app.test",
      target: { kind: "preview" },
    });
  });
});

describe("runtimePanelErrorText", () => {
  const error = (reason: RuntimePanelError["reason"]) =>
    new RuntimePanelError({ message: "server text", reason });

  it("explains each new reason", () => {
    expect(runtimePanelErrorText(error("panel-failed"))).toBe(
      "The panel's last refresh failed, so its rows may be out of date. Try again once it refreshes.",
    );
    expect(runtimePanelErrorText(error("unsafe-row"))).toBe(
      'T3 Code won\'t run this action: a value from the row starts with "-", so the command could read it as an option.',
    );
    expect(runtimePanelErrorText(error("thread-mismatch"))).toBe(
      "This thread belongs to another project, so the panel can't run for it.",
    );
  });

  it("leaves other reasons and other errors to the caller", () => {
    expect(runtimePanelErrorText(error("unknown-panel"))).toBeNull();
    expect(runtimePanelErrorText(new Error("boom"))).toBeNull();
  });
});

describe("threadQueueCount", () => {
  it("sums the given threads and ignores the rest", () => {
    const counts = {
      running: 3,
      queued: 2,
      threads: { a: { running: 1, queued: 1 }, b: { running: 1, queued: 0 } },
    };
    expect(threadQueueCount(counts, ["a", "b"], "running")).toBe(2);
    expect(threadQueueCount(counts, ["a"], "queued")).toBe(1);
    expect(threadQueueCount(counts, ["c"], "running")).toBe(0);
    expect(threadQueueCount({ running: 1, queued: 0 }, ["a"], "running")).toBe(0);
  });
});

describe("threadDetailsQueueCounts", () => {
  it("shows the thread's share when rows name threads, else the whole panel", () => {
    const named = { running: 3, queued: 2, threads: { a: { running: 1, queued: 0 } } };
    expect(threadDetailsQueueCounts(named, "a")).toEqual({ running: 1, queued: 0 });
    expect(threadDetailsQueueCounts({ ...named, threads: {} }, "a")).toEqual({
      running: 0,
      queued: 0,
    });
    expect(threadDetailsQueueCounts({ running: 3, queued: 2 }, "a")).toMatchObject({
      running: 3,
      queued: 2,
    });
  });
});

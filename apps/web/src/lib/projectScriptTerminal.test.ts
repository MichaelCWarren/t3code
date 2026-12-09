import { describe, expect, it } from "vite-plus/test";

import { findReusableProjectScriptTerminal } from "./projectScriptTerminal";

describe("findReusableProjectScriptTerminal", () => {
  it.each([
    {
      name: "skips an idle host terminal, even when it is active",
      drawerTerminalIds: ["term-2-host", "term-1"],
      activeTerminalId: "term-2-host",
      panelTerminalIds: [],
      runningTerminalIds: [],
      expected: "term-1",
    },
    {
      name: "finds nothing when only a host terminal exists",
      drawerTerminalIds: ["term-2-host"],
      activeTerminalId: "term-2-host",
      panelTerminalIds: [],
      runningTerminalIds: [],
      expected: null,
    },
    {
      name: "a host script skips the active runtime terminal for an idle host one",
      drawerTerminalIds: ["term-1", "term-2-host"],
      activeTerminalId: "term-1",
      host: true,
      panelTerminalIds: [],
      runningTerminalIds: [],
      expected: "term-2-host",
    },
    {
      name: "a host script finds nothing when only runtime terminals exist",
      drawerTerminalIds: ["term-1"],
      activeTerminalId: "term-1",
      host: true,
      panelTerminalIds: [],
      runningTerminalIds: [],
      expected: null,
    },
    {
      name: "never reuses a right-panel terminal, even when stale in drawer state",
      drawerTerminalIds: ["term-1"],
      activeTerminalId: "term-1",
      panelTerminalIds: ["term-1"],
      runningTerminalIds: [],
      expected: null,
    },
    {
      name: "reuses the active idle drawer terminal",
      drawerTerminalIds: ["term-1", "term-2"],
      activeTerminalId: "term-2",
      panelTerminalIds: [],
      runningTerminalIds: [],
      expected: "term-2",
    },
    {
      name: "falls back to another idle drawer terminal when the active one is busy",
      drawerTerminalIds: ["term-1", "term-2"],
      activeTerminalId: "term-1",
      panelTerminalIds: [],
      runningTerminalIds: ["term-1"],
      expected: "term-2",
    },
    {
      name: "finds nothing when every drawer terminal is busy",
      drawerTerminalIds: ["term-1"],
      activeTerminalId: "term-1",
      panelTerminalIds: [],
      runningTerminalIds: ["term-1"],
      expected: null,
    },
    {
      name: "skips an idle terminal whose close is still pending",
      drawerTerminalIds: ["term-1"],
      activeTerminalId: "term-1",
      panelTerminalIds: [],
      runningTerminalIds: [],
      closingTerminalIds: ["term-1"],
      expected: null,
    },
    {
      name: "leaves a finished worktree setup shell alone: reopening it restarts the shell and clears its output",
      drawerTerminalIds: ["setup-prepare-demo"],
      activeTerminalId: "setup-prepare-demo",
      panelTerminalIds: [],
      runningTerminalIds: [],
      expected: null,
    },
    {
      name: "leaves a settle script's shell alone",
      drawerTerminalIds: ["settle-cleanup-1a2b3c4d", "term-2"],
      activeTerminalId: "settle-cleanup-1a2b3c4d",
      panelTerminalIds: [],
      runningTerminalIds: [],
      expected: "term-2",
    },
  ])("$name", ({ panelTerminalIds, closingTerminalIds = [], host = false, expected, ...input }) => {
    expect(
      findReusableProjectScriptTerminal({
        ...input,
        host,
        panelTerminalIds: new Set(panelTerminalIds),
        closingTerminalIds,
      }),
    ).toBe(expected);
  });
});

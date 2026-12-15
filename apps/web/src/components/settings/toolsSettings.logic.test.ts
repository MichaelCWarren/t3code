import {
  ProviderDriverKind,
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type McpServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  formatAgentSourcesCompact,
  formatAgentSourcesDetail,
  isAgentMcpServerInT3,
} from "./toolsSettings.logic";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (name: string): AgentMcpServer => ({
  name,
  transport,
  valuesToEnter: [],
  dropped: [],
  sources: [],
});
const saved: McpServerConfig = { enabled: true, transport };

describe("isAgentMcpServerInT3", () => {
  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["t3-code", new Set(["t3-code-2"])],
    ] as const) {
      const server = agentServer(name);
      const imported = suggestMcpServerName(name, taken);
      expect(isAgentMcpServerInT3(server, { [imported]: saved })).toBe(true);
      expect(
        isAgentMcpServerInT3(server, {
          [imported]: { ...saved, transport: { ...transport, url: "https://other.example/mcp" } },
        }),
      ).toBe(false);
    }
  });
});

const hostSource: AgentMcpServerSource = {
  agent: "Claude",
  driver: ProviderDriverKind.make("claudeAgent"),
  file: "~/.claude.json",
};
const runtimeSource = (projectTitle: string): AgentMcpServerSource => ({
  ...hostSource,
  runtime: { id: "runtime-1", displayName: "Devcontainer", projectTitle },
});

describe("agent source labels", () => {
  it("names the runtime and shows one label per runtime", () => {
    expect(
      formatAgentSourcesCompact([hostSource, runtimeSource("t3code"), runtimeSource("other")]),
    ).toBe("Claude, Claude · Devcontainer");
  });

  it("lists runtime and project title in the detail", () => {
    expect(formatAgentSourcesDetail([hostSource, runtimeSource("t3code")])).toBe(
      "Claude (~/.claude.json)\nClaude · Devcontainer · t3code (~/.claude.json)",
    );
  });
});

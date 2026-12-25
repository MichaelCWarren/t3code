import {
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type McpServerConfig,
} from "@t3tools/contracts/agentTools";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  formatAgentSourcesCompact,
  formatAgentSourcesDetail,
  isAgentMcpServerInT3,
} from "./toolsSettings.ts";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (
  name: string,
  serverTransport: AgentMcpServer["transport"] = transport,
): AgentMcpServer => ({
  name,
  transport: serverTransport,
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

  it("pairs each variable once, ignoring case only in HTTP header names", () => {
    type Variable = { name: string; value: string; sensitive: boolean };
    const http = (headers: ReadonlyArray<Variable>) => ({
      type: "http" as const,
      url: transport.url,
      headers,
    });
    const stdio = (env: ReadonlyArray<Variable>) => ({
      type: "stdio" as const,
      command: "node",
      args: [],
      env,
    });
    const v = (name: string, value: string, sensitive = false) => ({ name, value, sensitive });
    const cases = [
      [
        http([v("Authorization", "", true), v("X-Key", "${KEY}")]),
        http([v("authorization", "", true), v("x-key", "${KEY}")]),
        true,
      ],
      [http([v("X-Key", "${KEY}")]), http([v("x-key", "${OTHER}")]), false],
      [http([v("X", "one"), v("x", "one")]), http([v("x", "one"), v("X", "two")]), false],
      [http([v("X", "", true), v("x", "two")]), http([v("X", "one"), v("x", "two")]), true],
      [stdio([v("API_KEY", "${API_KEY}")]), stdio([v("api_key", "${API_KEY}")]), false],
    ] as const;
    for (const [found, own, expected] of cases) {
      expect(
        isAgentMcpServerInT3(agentServer("s", found), { s: { enabled: true, transport: own } }),
      ).toBe(expected);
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

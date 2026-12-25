import type { ProjectRuntimeTarget } from "@t3tools/contracts/projectRuntimes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { McpProviderSessionConfig } from "./mcpSession.ts";

/** A project runtime failure; `runtimeFailureIn` finds it by its `code` under a provider's error. */
export interface RuntimeAgentFailure extends Error {
  readonly _tag: string;
  readonly code: string;
}

export interface RuntimeAgentProcess {
  /** The runtime's exec client, which runs on the host. */
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  /** Goes to stdin before the protocol: the shell inside the runtime reads the agent's environment from it. */
  readonly stdinPreamble: string | undefined;
  /** Killing the exec client leaves the agent running inside the runtime; this stops it there. */
  readonly stop: Effect.Effect<void>;
  /** Takes T3's own lines off the agent's stderr and returns the rest. */
  readonly readStderr: (chunk: string) => string;
  /** After the exit and the end of stderr: the runtime's failure, or `undefined` if the agent exited by itself. */
  readonly exitFailure: (exitCode: number | null) => Effect.Effect<RuntimeAgentFailure | undefined>;
}

export interface RuntimeAgentLaunchShape {
  /** Argv and env keep host paths; they are mapped into the runtime here. */
  readonly start: (input: {
    readonly target: ProjectRuntimeTarget;
    /** Names the runtime's `providerBinaries` entry. */
    readonly driver: string;
    /** The command when the runtime names none for the driver. */
    readonly binary: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  }) => Effect.Effect<RuntimeAgentProcess, RuntimeAgentFailure>;
  /** Points the session's MCP endpoint at the address the runtime reaches the host by. */
  readonly mcpSession: (
    mcpSession: McpProviderSessionConfig | undefined,
    target: ProjectRuntimeTarget,
  ) => McpProviderSessionConfig | undefined;
}

/**
 * How a provider package starts its agent inside a project runtime. The server installs the live
 * one; without it no policy carries a runtime, so `start` is never reached.
 */
export const RuntimeAgentLaunch = Context.Reference<RuntimeAgentLaunchShape>(
  "@t3tools/provider-core/server/RuntimeAgentLaunch",
  {
    defaultValue: () => ({
      start: () => Effect.die(new Error("This server has no project runtime launcher.")),
      mcpSession: (mcpSession) => mcpSession,
    }),
  },
);

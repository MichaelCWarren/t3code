import type { SpawnOptions as ClaudeSpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type {
  ProjectRuntimeConfig,
  ProjectRuntimeTarget,
} from "@t3tools/contracts/projectRuntimes";
import { RuntimeAgentLaunch } from "@t3tools/provider-core/server/RuntimeAgentLaunch";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as CodexErrors from "effect-codex-app-server/errors";
import type * as CodexClient from "effect-codex-app-server/client";
import type { spawnClaudeProcessGroup } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  buildRuntimeExec,
  isRuntimeFailureExit,
  makeRuntimeMarkerParser,
  mapRuntimeArg,
  runtimeEnvironment,
  runtimeFailureReason,
  type RuntimeProcessMarker,
} from "../runtimeExec.ts";
import { RuntimeExecFailedError } from "./errors.ts";
import {
  RuntimeSessions,
  withRuntimeMcpEndpoint,
  type RuntimeSessionsShape,
} from "./RuntimeSessions.ts";

const STDERR_TAIL_CHARS = 4_096;
const STDERR_DRAIN_TIMEOUT = "1 second";
const CODEX_APP_SERVER_FORCE_KILL_AFTER = "2 seconds";
const encoder = new TextEncoder();

/** What T3 itself adds to an agent's environment, plus the runtime's own `env` and passthrough. */
const runtimeAgentEnvironment = (input: {
  readonly runtime: ProjectRuntimeConfig;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly hostEnvironment: NodeJS.ProcessEnv;
}): Record<string, string> => {
  const explicit: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.env)) {
    if (value === undefined || input.hostEnvironment[name] === value) continue;
    explicit[name] = mapRuntimeArg(input.runtime, value);
  }
  return runtimeEnvironment({
    hostEnv: input.hostEnvironment,
    runtime: input.runtime,
    explicit,
  });
};

const execFailure = (runtime: ProjectRuntimeConfig, cause: unknown) =>
  new RuntimeExecFailedError({
    runtimeDisplayName: runtime.displayName,
    exitCode: null,
    reason: cause instanceof Error ? cause.message : String(cause),
    cause,
  });

const lastStderrLine = (stderr: string): string =>
  runtimeFailureReason(stderr) ?? "the runtime itself failed";

const missingFolderReason = (runtimeCwd: string | undefined) =>
  `the folder ${runtimeCwd ?? "for this thread"} doesn't exist inside the runtime`;

/**
 * An exit with the runtime's failure code before the marker is the runtime failing, unless the
 * host group watcher failed to enter a missing host folder (it exits with the same code). A
 * missing runtime folder is its own failure and never the runtime's.
 */
const classifyRuntimeExit = Effect.fn("agentLaunch.classifyRuntimeExit")(function* (input: {
  readonly runtime: ProjectRuntimeConfig;
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly markerSeen: boolean;
  readonly cwdMissing: boolean;
  readonly runtimeCwd: string | undefined;
  readonly hostCwd: string | undefined;
  readonly fileSystem: Pick<FileSystem.FileSystem, "exists">;
}) {
  if (input.cwdMissing) {
    return new RuntimeExecFailedError({
      runtimeDisplayName: input.runtime.displayName,
      exitCode: input.exitCode,
      reason: missingFolderReason(input.runtimeCwd),
    });
  }
  if (!isRuntimeFailureExit(input.runtime, input.exitCode, input.markerSeen)) return undefined;
  if (
    input.hostCwd !== undefined &&
    !(yield* input.fileSystem.exists(input.hostCwd).pipe(Effect.orElseSucceed(() => true)))
  ) {
    return undefined;
  }
  return new RuntimeExecFailedError({
    runtimeDisplayName: input.runtime.displayName,
    exitCode: input.exitCode,
    reason: lastStderrLine(input.stderr),
  });
});

/** Parses the stop marker off the front of stderr and keeps the rest for the caller. */
const makeMarkerTap = (execId: string, onMarker: (marker: RuntimeProcessMarker) => void) => {
  const parser = makeRuntimeMarkerParser(execId);
  return {
    cwdMissing: parser.cwdMissing,
    strip: (chunk: string): string => {
      const parsed = parser.push(chunk);
      if (parsed.marker !== undefined) onMarker(parsed.marker);
      return parsed.output;
    },
    flush: parser.flush,
  };
};

export interface ClaudeRuntimeSpawn {
  readonly child: ReturnType<typeof spawnClaudeProcessGroup>;
  /** Resolves a runtime failure once the process has exited; also tells the runtime service. */
  readonly classifyExit: Effect.Effect<RuntimeExecFailedError | undefined>;
}

export function claudeRuntimeSpawn(input: {
  readonly target: ProjectRuntimeTarget;
  readonly spawnOptions: ClaudeSpawnOptions;
  /** How many leading `spawnOptions.args` belong to the host launcher, not to the CLI. */
  readonly hostLauncherArgCount: number;
  readonly hostEnvironment: NodeJS.ProcessEnv;
  readonly runtimeSessions: RuntimeSessionsShape;
  readonly fileSystem: Pick<FileSystem.FileSystem, "exists">;
  readonly runFork: (effect: Effect.Effect<void>) => void;
  readonly spawnGroup: typeof spawnClaudeProcessGroup;
  readonly onStderr: (text: string) => void;
  readonly onStderrClose: () => void;
  readonly register: Parameters<typeof spawnClaudeProcessGroup>[4];
  readonly launchChild: Parameters<typeof spawnClaudeProcessGroup>[5];
}): ClaudeRuntimeSpawn {
  const { runtime, runtimeId, projectRoot, projectId } = input.target;
  const { spawnOptions } = input;
  let exec: ReturnType<typeof buildRuntimeExec>;
  try {
    exec = buildRuntimeExec({
      runtime,
      projectRoot,
      ...(spawnOptions.cwd === undefined ? {} : { cwd: spawnOptions.cwd }),
      command: runtime.providerBinaries?.claudeAgent ?? "claude",
      args: spawnOptions.args
        .slice(input.hostLauncherArgCount)
        .map((arg) => mapRuntimeArg(runtime, arg)),
      env: runtimeAgentEnvironment({
        runtime,
        env: spawnOptions.env,
        hostEnvironment: input.hostEnvironment,
      }),
      tty: false,
    });
  } catch (cause) {
    throw execFailure(runtime, cause);
  }

  let marker: RuntimeProcessMarker | undefined;
  let stopWanted = false;
  let stopped = false;
  let stderrTail = "";
  let stderrClosed: () => void = () => {};
  const stderrDone = new Promise<void>((resolve) => (stderrClosed = resolve));
  const forgetExec = input.runtimeSessions.rememberExec({
    projectId,
    runtimeId,
    projectRoot,
    execId: exec.execId,
    mode: "session",
  });
  // The exit can be reported before stderr is read, so a stop asked for early waits for the marker.
  const stopInsideOnce = () => {
    if (stopped || marker === undefined) return;
    stopped = true;
    input.runFork(
      input.runtimeSessions.stopInside({ runtime, projectRoot, marker, forget: forgetExec }),
    );
  };
  const markerTap = makeMarkerTap(exec.execId, (found) => {
    marker = found;
    if (stopWanted) stopInsideOnce();
  });
  const keepStderr = (output: string) => {
    stderrTail = (stderrTail + output).slice(-STDERR_TAIL_CHARS);
    if (output !== "") input.onStderr(output);
  };
  const stopInside = () => {
    stopWanted = true;
    stopInsideOnce();
  };

  const child = input.spawnGroup(
    {
      command: exec.command,
      args: [...exec.args],
      env: { ...input.hostEnvironment, ...exec.clientEnv },
      ...(spawnOptions.cwd === undefined ? {} : { cwd: spawnOptions.cwd }),
      signal: spawnOptions.signal,
    },
    stopInside,
    (text) => keepStderr(markerTap.strip(text)),
    () => {
      keepStderr(markerTap.flush());
      if (marker === undefined) forgetExec();
      stderrClosed();
      input.onStderrClose();
    },
    input.register,
    input.launchChild,
  );
  // The inner shell reads the environment before it hands stdin to the agent protocol.
  if (exec.stdinPreamble !== undefined) child.stdin.write(exec.stdinPreamble);

  const classifyExit = Effect.gen(function* () {
    if (child.exitCode === null) return undefined;
    yield* Effect.promise(() => stderrDone).pipe(Effect.timeoutOption(STDERR_DRAIN_TIMEOUT));
    const failure = yield* classifyRuntimeExit({
      runtime,
      exitCode: child.exitCode,
      stderr: stderrTail,
      markerSeen: marker !== undefined,
      cwdMissing: markerTap.cwdMissing(),
      runtimeCwd: exec.runtimeCwd,
      hostCwd: spawnOptions.cwd,
      fileSystem: input.fileSystem,
    });
    if (failure !== undefined && !markerTap.cwdMissing()) {
      yield* input.runtimeSessions
        .reportExecExit({ projectId, code: child.exitCode, stderr: stderrTail, markerSeen: false })
        .pipe(Effect.forkDetach);
    }
    return failure;
  });

  return { child, classifyExit };
}

/** One agent launch through the runtime's exec client, and what stops it inside the runtime. */
const runtimeAgentExec = Effect.fn("agentLaunch.runtimeAgentExec")(function* (input: {
  readonly target: ProjectRuntimeTarget;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly hostEnvironment: NodeJS.ProcessEnv;
  readonly runtimeSessions: RuntimeSessionsShape;
}) {
  const { runtime, runtimeId, projectRoot, projectId } = input.target;
  const exec = yield* Effect.try({
    try: () =>
      buildRuntimeExec({
        runtime,
        projectRoot,
        cwd: input.cwd,
        command: input.command,
        args: input.args.map((arg) => mapRuntimeArg(runtime, arg)),
        env: runtimeAgentEnvironment({
          runtime,
          env: input.environment,
          hostEnvironment: input.hostEnvironment,
        }),
        tty: false,
      }),
    catch: (cause) => execFailure(runtime, cause),
  });

  let marker: RuntimeProcessMarker | undefined;
  const markerTap = makeMarkerTap(exec.execId, (found) => (marker = found));
  const forgetExec = input.runtimeSessions.rememberExec({
    projectId,
    runtimeId,
    projectRoot,
    execId: exec.execId,
    mode: "session",
  });
  const stop = Effect.suspend(() => {
    if (marker === undefined) {
      forgetExec();
      return Effect.void;
    }
    return input.runtimeSessions.stopInside({
      runtime,
      projectRoot,
      marker,
      forget: forgetExec,
    });
  });
  return { exec, markerTap, markerSeen: () => marker !== undefined, stop };
});

export interface CodexRuntimeAppServer {
  readonly command: ReturnType<typeof ChildProcess.make>;
  /** Stops the app-server inside the runtime; add it to the scope before spawning. */
  readonly stop: Effect.Effect<void>;
  readonly wrapHandle: (
    handle: ChildProcessSpawner.ChildProcessHandle,
  ) => ChildProcessSpawner.ChildProcessHandle;
  readonly mapClient: (
    client: CodexClient.CodexAppServerClient["Service"],
  ) => CodexClient.CodexAppServerClient["Service"];
}

export const codexRuntimeAppServer = Effect.fn("agentLaunch.codexRuntimeAppServer")(
  function* (input: {
    readonly target: ProjectRuntimeTarget;
    readonly args: ReadonlyArray<string>;
    readonly environment: NodeJS.ProcessEnv;
    readonly hostEnvironment: NodeJS.ProcessEnv;
    readonly runtimeSessions: RuntimeSessionsShape;
  }) {
    const { runtime, projectRoot, projectId } = input.target;
    const { exec, markerTap, markerSeen, stop } = yield* runtimeAgentExec({
      target: input.target,
      command: runtime.providerBinaries?.codex ?? "codex",
      args: input.args,
      // The app-server serves every thread of the project, so it starts at the project root.
      cwd: projectRoot,
      environment: input.environment,
      hostEnvironment: input.hostEnvironment,
      runtimeSessions: input.runtimeSessions,
    });
    const decoder = new TextDecoder();

    const runtimeExit = (error: CodexErrors.CodexAppServerError) =>
      error._tag === "CodexAppServerProcessExitedError" &&
      isRuntimeFailureExit(runtime, error.code ?? null, markerSeen())
        ? error
        : undefined;
    // Wrapped, not replaced, so the result is still a `CodexAppServerError` for the client's types.
    const asRuntimeFailure = (
      exited: CodexErrors.CodexAppServerProcessExitedError,
      reason = lastStderrLine(exited.stderr ?? ""),
    ) =>
      new CodexErrors.CodexAppServerProcessExitedError({
        ...(exited.code === undefined ? {} : { code: exited.code }),
        ...(exited.pid === undefined ? {} : { pid: exited.pid }),
        ...(exited.stderr === undefined ? {} : { stderr: exited.stderr }),
        cause: new RuntimeExecFailedError({
          runtimeDisplayName: runtime.displayName,
          exitCode: exited.code ?? null,
          reason,
          cause: exited,
        }),
      });
    const mapFailure = <A>(effect: Effect.Effect<A, CodexErrors.CodexAppServerError>) =>
      effect.pipe(
        Effect.catch((error) => {
          if (error._tag === "CodexAppServerProcessExitedError" && markerTap.cwdMissing()) {
            return Effect.fail(asRuntimeFailure(error, missingFolderReason(exec.runtimeCwd)));
          }
          const exited = runtimeExit(error);
          return exited === undefined
            ? Effect.fail(error)
            : input.runtimeSessions
                .reportExecExit({
                  projectId,
                  code: exited.code ?? null,
                  stderr: exited.stderr ?? "",
                  markerSeen: false,
                })
                .pipe(Effect.forkDetach, Effect.andThen(Effect.fail(asRuntimeFailure(exited))));
        }),
      );

    let preamblePending = exec.stdinPreamble !== undefined;
    const preamble = encoder.encode(exec.stdinPreamble ?? "");
    return {
      command: ChildProcess.make(exec.command, [...exec.args], {
        shell: false,
        forceKillAfter: CODEX_APP_SERVER_FORCE_KILL_AFTER,
        ...(exec.clientEnv === undefined ? {} : { env: { ...exec.clientEnv }, extendEnv: true }),
      }),
      stop,
      wrapHandle: (handle) => ({
        ...handle,
        // The inner shell reads the environment before it hands stdin to the app-server.
        stdin: Sink.mapInputArray(handle.stdin, (chunks) => {
          if (!preamblePending) return chunks;
          preamblePending = false;
          return [preamble, ...chunks];
        }),
        stderr: handle.stderr.pipe(
          Stream.map((chunk) => markerTap.strip(decoder.decode(chunk, { stream: true }))),
          Stream.concat(Stream.sync(() => markerTap.strip(decoder.decode()) + markerTap.flush())),
          Stream.map((text) => encoder.encode(text)),
        ),
      }),
      mapClient: (client) => ({
        ...client,
        awaitTermination: mapFailure(client.awaitTermination),
        request: (method, payload) => mapFailure(client.request(method, payload)),
      }),
    } satisfies CodexRuntimeAppServer;
  },
);

/** Lets provider packages, which cannot import the server, start their agent in a runtime. */
export const runtimeAgentLaunchLayer = Layer.effect(
  RuntimeAgentLaunch,
  Effect.gen(function* () {
    const runtimeSessions = yield* RuntimeSessions;
    const hostEnvironment = yield* HostProcess.Environment;
    const fileSystem = yield* FileSystem.FileSystem;
    return RuntimeAgentLaunch.of({
      mcpSession: (mcpSession, target) => withRuntimeMcpEndpoint(mcpSession, { runtime: target }),
      start: Effect.fn("agentLaunch.startRuntimeAgent")(function* (input) {
        const { runtime, projectId } = input.target;
        const { exec, markerTap, markerSeen, stop } = yield* runtimeAgentExec({
          target: input.target,
          command: runtime.providerBinaries?.[input.driver] ?? input.binary,
          args: input.args,
          cwd: input.cwd,
          environment: input.env,
          hostEnvironment,
          runtimeSessions,
        });
        let stderrTail = "";
        return {
          command: exec.command,
          args: exec.args,
          env: { ...hostEnvironment, ...exec.clientEnv },
          stdinPreamble: exec.stdinPreamble,
          stop,
          readStderr: (chunk) => {
            const output = markerTap.strip(chunk);
            stderrTail = (stderrTail + output).slice(-STDERR_TAIL_CHARS);
            return output;
          },
          exitFailure: Effect.fn("agentLaunch.runtimeAgentExitFailure")(function* (exitCode) {
            const failure = yield* classifyRuntimeExit({
              runtime,
              exitCode,
              stderr: stderrTail,
              markerSeen: markerSeen(),
              cwdMissing: markerTap.cwdMissing(),
              runtimeCwd: exec.runtimeCwd,
              hostCwd: input.cwd,
              fileSystem,
            });
            if (failure !== undefined && !markerTap.cwdMissing()) {
              yield* runtimeSessions
                .reportExecExit({
                  projectId,
                  code: exitCode,
                  stderr: stderrTail,
                  markerSeen: false,
                })
                .pipe(Effect.forkDetach);
            }
            return failure;
          }),
        };
      }),
    });
  }),
);

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { ProcessRunner, type ProcessRunError, type ProcessRunOutput } from "../processRunner.ts";
import { withoutHostSessionVariables } from "../provider/Drivers/ClaudeHome.ts";

export interface HostExecInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly stdin?: string | undefined;
  readonly timeoutSeconds: number;
  readonly maxOutputBytes: number;
  readonly outputMode: "error" | "truncate";
  readonly tailBytes?: number | undefined;
  readonly onStdoutChunk?: ChunkListener | undefined;
  readonly onStderrChunk?: ChunkListener | undefined;
}

export interface HostExecOutput extends ProcessRunOutput {
  readonly tail: string;
  readonly tailTruncated: boolean;
}

const makeTailBuffer = (tailBytes: number) => {
  let kept = Buffer.alloc(0);
  let arrivedBytes = 0;
  return {
    push: (chunk: Uint8Array) => {
      arrivedBytes += chunk.byteLength;
      const joined = Buffer.concat([kept, chunk]);
      kept =
        joined.byteLength > tailBytes ? joined.subarray(joined.byteLength - tailBytes) : joined;
    },
    read: () => {
      const tailTruncated = arrivedBytes > tailBytes;
      let start = 0;
      // The cut can land inside a multi-byte character; drop its continuation bytes.
      if (tailTruncated) {
        while (
          start < Math.min(3, kept.byteLength) &&
          (kept.readUInt8(start) & 0b1100_0000) === 0b1000_0000
        ) {
          start += 1;
        }
      }
      return { tail: new TextDecoder().decode(kept.subarray(start)), tailTruncated };
    },
  };
};

type ChunkListener = (chunk: Uint8Array) => void;

const joinListeners = (
  ...listeners: ReadonlyArray<ChunkListener | undefined>
): ChunkListener | undefined => {
  const present = listeners.filter((listener) => listener !== undefined);
  if (present.length <= 1) return present[0];
  return (chunk) => {
    for (const listener of present) listener(chunk);
  };
};

export const runHostExec = Effect.fn("hostExec.run")(function* (
  runner: ProcessRunner["Service"],
  input: HostExecInput,
): Effect.fn.Return<HostExecOutput, ProcessRunError> {
  const tailBuffer = input.tailBytes === undefined ? undefined : makeTailBuffer(input.tailBytes);
  const output = yield* runner.run({
    command: input.command,
    args: input.args,
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    // The child gets exactly `env`: merging would put back the variables the caller removed.
    ...(input.env === undefined ? {} : { env: input.env, extendEnv: false }),
    ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
    onStdoutChunk: joinListeners(tailBuffer?.push, input.onStdoutChunk),
    onStderrChunk: joinListeners(tailBuffer?.push, input.onStderrChunk),
    timeout: Duration.seconds(input.timeoutSeconds),
    timeoutBehavior: "timedOutResult",
    maxOutputBytes: input.maxOutputBytes,
    outputMode: input.outputMode,
  });
  return { ...output, ...(tailBuffer?.read() ?? { tail: "", tailTruncated: false }) };
});

export const hostExecEnvironment = (
  base: NodeJS.ProcessEnv,
  extra: Record<string, string>,
): NodeJS.ProcessEnv => ({ ...withoutHostSessionVariables(base), ...extra });

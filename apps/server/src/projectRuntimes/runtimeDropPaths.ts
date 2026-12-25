import type { ProjectRuntimeConfig } from "@t3tools/contracts/projectRuntimes";
import { RUNTIME_DROP_COPY_MAX_BYTES } from "@t3tools/contracts/projectRuntimeState";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { removeStagedTree } from "../attachmentStore.ts";
import { ProcessRunner } from "../processRunner.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { buildRuntimeExec, inspectRuntimeStderr, isRuntimeFailureExit } from "./runtimeExec.ts";
import { truncate } from "./runtimeMessages.ts";

const PROBE_TIMEOUT = Duration.seconds(15);

// Prints `ok` when the path is a folder (expect `d`) or a regular file of exactly `expect` bytes.
const PROBE_SCRIPT = `while [ "$#" -ge 2 ]; do
  p=$1; e=$2; shift 2
  if [ "$e" = d ]; then
    if [ -d "$p" ]; then echo ok; else echo no; fi
  elif [ -f "$p" ]; then
    n=$(wc -c < "$p" 2>/dev/null) || n=-1
    if [ "$((n + 0))" = "$e" ]; then echo ok; else echo no; fi
  else
    echo no
  fi
done`;

/** One entry per path, true when the runtime sees it; undefined when the probe itself failed. */
export const probeRuntimePaths = Effect.fn("runtimeDropPaths.probe")(
  function* (input: {
    readonly runtime: ProjectRuntimeConfig;
    readonly projectRoot: string;
    readonly entries: ReadonlyArray<{
      readonly runtimePath: string;
      readonly expect: number | "directory";
    }>;
  }) {
    const runner = yield* ProcessRunner;
    const exec = yield* Effect.try({
      try: () =>
        buildRuntimeExec({
          runtime: input.runtime,
          projectRoot: input.projectRoot,
          command: "sh",
          args: [
            "-c",
            PROBE_SCRIPT,
            "t3-drop-probe",
            ...input.entries.flatMap(({ runtimePath, expect }) => [
              runtimePath,
              expect === "directory" ? "d" : String(expect),
            ]),
          ],
          env: {},
          tty: false,
        }),
      catch: () => undefined,
    });
    const result = yield* runner.run({
      command: exec.command,
      args: exec.args,
      ...(exec.stdinPreamble === undefined ? {} : { stdin: exec.stdinPreamble }),
      timeout: PROBE_TIMEOUT,
      timeoutBehavior: "timedOutResult",
      maxOutputBytes: 65_536,
      outputMode: "truncate",
    });
    if (
      result.timedOut ||
      result.code !== 0 ||
      isRuntimeFailureExit(
        input.runtime,
        result.code,
        inspectRuntimeStderr(result.stderr, exec.execId).markerSeen,
      )
    ) {
      return undefined;
    }
    const lines = result.stdout
      .trim()
      .split("\n")
      .map((line) => line.trim());
    if (
      lines.length !== input.entries.length ||
      lines.some((line) => line !== "ok" && line !== "no")
    ) {
      return undefined;
    }
    return lines.map((line) => line === "ok");
  },
  Effect.orElseSucceed(() => undefined),
);

// Symlinks count 0 because `copy` keeps them as links.
// shortcut: walks every entry one at a time, so a large folder under the cap costs a full
// walk per drop; move to a native `du`-style walk if very large drops show up slow.
const sizeWithin = Effect.fn("runtimeDropPaths.size")(function* (
  directory: string,
  budget: number,
): Effect.fn.Return<number, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let total = 0;
  for (const entry of yield* fs.readDirectoryEntries(directory)) {
    const full = path.join(directory, entry.name);
    if (entry.type === "Directory") total += yield* sizeWithin(full, budget - total);
    else if (entry.type === "File") total += Number((yield* fs.lstat(full)).size);
    if (total > budget) break;
  }
  return total;
});

export const dropCopyFailed = (name: string, reason: string) => ({
  _tag: "Failed" as const,
  message: truncate(
    `T3 Code couldn't copy "${name}" into the runtime's attachments folder: ${reason}`,
  ),
});

/** Copies one dropped file or folder under the thread's staging folder, or says why not. */
export const stageDroppedCopy = Effect.fn("runtimeDropPaths.stage")(function* (input: {
  readonly realPath: string;
  readonly name: string;
  readonly type: "File" | "Directory";
  readonly size: number;
  readonly threadDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const failed = (reason: string) => dropCopyFailed(input.name, reason);

  const total =
    input.type === "File"
      ? Effect.succeed(input.size)
      : sizeWithin(input.realPath, RUNTIME_DROP_COPY_MAX_BYTES);
  const measured = yield* total.pipe(Effect.result);
  if (measured._tag === "Failure") return failed(measured.failure.message);
  if (measured.success > RUNTIME_DROP_COPY_MAX_BYTES) return { _tag: "TooLarge" as const };

  const dropDir = path.join(input.threadDir, yield* random.uuidV4());
  const target = path.join(dropDir, input.name);
  if (target === dropDir || !isWithinRoot(path, target, dropDir)) {
    return failed("the name isn't a valid file name.");
  }
  const copied = yield* fs.makeDirectory(dropDir, { recursive: true }).pipe(
    Effect.andThen(fs.copy(input.realPath, target)),
    Effect.onError(() =>
      removeStagedTree(fs, dropDir).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not remove a partial dropped copy.", { dropDir, cause }),
        ),
      ),
    ),
    Effect.result,
  );
  if (copied._tag === "Failure") return failed(copied.failure.message);
  return { _tag: "Copied" as const, hostPath: target };
});

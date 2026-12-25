import type { ProjectRuntimeTarget } from "@t3tools/contracts/projectRuntimes";
import { RuntimeUnavailableError } from "@t3tools/contracts/projectRuntimeState";
import { SecretRequestError } from "@t3tools/contracts/secretRequest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { ProcessRunner } from "../processRunner.ts";
import {
  buildRuntimeExec,
  inspectRuntimeStderr,
  isRuntimeFailureExit,
  runtimeDiagnostics,
} from "./runtimeExec.ts";

type RuntimeSecretTarget = Pick<ProjectRuntimeTarget, "runtime" | "runtimeId" | "projectRoot">;

const EXEC_TIMEOUT = Duration.seconds(30);
const SECRET_FILE_NAME = /^[0-9a-f]{32}$/;
const SECRET_DIR_SUFFIX = "/.t3/secret-files";

const HOME_GUARD = `case "$HOME" in
  /*) ;;
  *) echo "HOME is not an absolute path" >&2; exit 1 ;;
esac
dir="$HOME${SECRET_DIR_SUFFIX}"`;

const HEX_NAME = "[0-9a-f]".repeat(32);
// Top level only, and only names this module writes, like the host sweep's FILE_NAME_PATTERN.
const REMOVE_EXPIRED = `find "$dir/." ! -name . -prune -type f \\( -name '${HEX_NAME}' -o -name '${HEX_NAME}.partial' \\) -mtime +0 -exec rm -f {} +`;

// $1 is the mode (check or write), $2 the file name; the value arrives on stdin after the preamble.
const SECRET_FILE_SCRIPT = `${HOME_GUARD}
file="$dir/$2"
if [ "$1" = check ]; then
  [ -f "$file" ] && echo "$file"
  exit 0
fi
umask 077
partial="$file.partial"
# Drain stdin so the runner's stdin write never hits a closed pipe.
if [ -f "$file" ]; then
  cat > /dev/null
  echo "$file"
  exit 0
fi
mkdir -p "$dir" && chmod 700 "$dir" || exit 1
# Some images set HOME to the bind-mounted workspace; keep the files out of git there.
[ -f "$dir/.gitignore" ] || echo '*' > "$dir/.gitignore" || exit 1
${REMOVE_EXPIRED}
rm -f "$partial"
set -C
cat > "$partial" || { rm -f "$partial"; exit 1; }
# An exec client that drops stdin would otherwise leave an empty file that counts as delivered.
if [ ! -s "$partial" ]; then
  rm -f "$partial"
  echo "no secret arrived on stdin" >&2
  exit 1
fi
mv "$partial" "$file" || exit 1
echo "$file"`;

const SWEEP_SCRIPT = `${HOME_GUARD}
[ -d "$dir" ] || exit 0
${REMOVE_EXPIRED}
exit 0`;

const storeFailed = (cause: unknown) => new SecretRequestError({ reason: "store_failed", cause });

const runInRuntime = Effect.fn("runtimeSecretFiles.run")(function* (
  { runtime, runtimeId, projectRoot }: RuntimeSecretTarget,
  script: string,
  scriptName: string,
  args: ReadonlyArray<string>,
  value = "",
) {
  const runner = yield* ProcessRunner;
  const exec = yield* Effect.try({
    try: () =>
      buildRuntimeExec({
        runtime,
        projectRoot,
        command: "sh",
        args: ["-c", script, scriptName, ...args],
        env: {},
        tty: false,
      }),
    catch: storeFailed,
  });
  const result = yield* runner
    .run({
      command: exec.command,
      args: exec.args,
      stdin: (exec.stdinPreamble ?? "") + value,
      timeout: EXEC_TIMEOUT,
      timeoutBehavior: "timedOutResult",
      maxOutputBytes: 65_536,
      outputMode: "truncate",
    })
    .pipe(Effect.mapError(storeFailed));
  if (result.timedOut) return yield* storeFailed(new Error("The runtime command timed out."));
  const diagnostics = runtimeDiagnostics(result.stderr, "", exec.execId);
  if (
    isRuntimeFailureExit(
      runtime,
      result.code,
      inspectRuntimeStderr(result.stderr, exec.execId).markerSeen,
    )
  ) {
    return yield* storeFailed(
      new RuntimeUnavailableError({
        runtimeId,
        displayName: runtime.displayName,
        exitCode: result.code!,
        ...diagnostics,
      }),
    );
  }
  if (result.code !== 0) {
    return yield* storeFailed(
      new Error(`The runtime command exited with ${result.code}. ${diagnostics.diagnostics ?? ""}`),
    );
  }
  return result.stdout;
});

const runSecretFileScript = Effect.fn("runtimeSecretFiles.runSecretFileScript")(function* (
  target: RuntimeSecretTarget,
  mode: "check" | "write",
  name: string,
  value?: string,
) {
  if (!SECRET_FILE_NAME.test(name)) {
    return yield* storeFailed(new Error("Invalid secret file name."));
  }
  const stdout = yield* runInRuntime(
    target,
    SECRET_FILE_SCRIPT,
    "t3-secret-file",
    [mode, name],
    value,
  );
  const path = stdout
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line !== "");
  return path?.startsWith("/") === true && path.endsWith(`${SECRET_DIR_SUFFIX}/${name}`)
    ? path
    : undefined;
});

export const existingRuntimeSecretFile = Effect.fn("runtimeSecretFiles.existing")(function* (
  target: RuntimeSecretTarget,
  name: string,
) {
  return yield* runSecretFileScript(target, "check", name);
});

export const writeRuntimeSecretFile = Effect.fn("runtimeSecretFiles.write")(function* (
  target: RuntimeSecretTarget,
  name: string,
  value: string,
) {
  const path = yield* runSecretFileScript(target, "write", name, value);
  if (path === undefined) {
    return yield* storeFailed(new Error("The runtime did not report the secret file path."));
  }
  return path;
});

export const sweepRuntimeSecretFiles = Effect.fn("runtimeSecretFiles.sweep")(function* (
  target: RuntimeSecretTarget,
) {
  yield* runInRuntime(target, SWEEP_SCRIPT, "t3-secret-sweep", []).pipe(
    Effect.asVoid,
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not sweep expired secret files in a runtime", {
        runtimeId: target.runtimeId,
        cause,
      }),
    ),
  );
});

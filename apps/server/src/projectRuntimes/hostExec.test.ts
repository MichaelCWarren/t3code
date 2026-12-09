import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProcessRunner from "../processRunner.ts";
import { hostExecEnvironment, runHostExec } from "./hostExec.ts";

const onLinux = HostProcess.Platform.defaultValue() === "linux";

const runWith = (input: Parameters<typeof runHostExec>[1]) =>
  Effect.gen(function* () {
    const runner = yield* ProcessRunner.ProcessRunner;
    return yield* runHostExec(runner, input);
  }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer))));

describe("runHostExec", () => {
  it.live.skipIf(!onLinux)("keeps the end of the output when the command times out", () =>
    Effect.gen(function* () {
      const output = yield* runWith({
        command: "sh",
        args: [
          "-c",
          "echo first-line; i=1; while [ $i -le 200 ]; do echo line-$i; i=$((i+1)); done; sleep 30",
        ],
        timeoutSeconds: 1,
        maxOutputBytes: 65_536,
        outputMode: "truncate",
        tailBytes: 64,
      });
      expect(output.timedOut).toBe(true);
      expect(output.tail).toContain("line-200");
      expect(output.tail).not.toContain("first-line");
      expect(output.tailTruncated).toBe(true);
    }),
  );

  it.live.skipIf(!onLinux)("puts stdout and stderr in the tail in arrival order", () =>
    Effect.gen(function* () {
      const output = yield* runWith({
        command: "sh",
        args: ["-c", "echo out-line; sleep 0.2; echo err-line >&2; exit 3"],
        timeoutSeconds: 10,
        maxOutputBytes: 65_536,
        outputMode: "truncate",
        tailBytes: 1024,
      });
      expect(output.code).toBe(3);
      expect(output.tail).toBe("out-line\nerr-line\n");
      expect(output.tailTruncated).toBe(false);
    }),
  );

  it.live.skipIf(!onLinux)("drops a multi-byte character the tail cut in half", () =>
    Effect.gen(function* () {
      const output = yield* runWith({
        command: "sh",
        args: ["-c", "printf '\\303\\251\\303\\251\\303\\251'"],
        timeoutSeconds: 10,
        maxOutputBytes: 65_536,
        outputMode: "truncate",
        tailBytes: 3,
      });
      expect(output.tail).toBe("é");
      expect(output.tailTruncated).toBe(true);
    }),
  );

  it.live.skipIf(!onLinux)("returns an empty tail without tailBytes", () =>
    Effect.gen(function* () {
      const output = yield* runWith({
        command: "sh",
        args: ["-c", "echo hello"],
        timeoutSeconds: 10,
        maxOutputBytes: 65_536,
        outputMode: "truncate",
      });
      expect(output.stdout).toBe("hello\n");
      expect(output.tail).toBe("");
      expect(output.tailTruncated).toBe(false);
    }),
  );

  it.live.skipIf(!onLinux)("replaces the environment instead of merging into it", () =>
    Effect.gen(function* () {
      const output = yield* runWith({
        command: "sh",
        args: [
          "-c",
          'echo "${ELECTRON_RUN_AS_NODE-unset} ${CLAUDECODE-unset} ${VITEST-unset} $FOO $T3CODE_PROJECT_ROOT"',
        ],
        env: hostExecEnvironment(
          { PATH: "/usr/bin:/bin", ELECTRON_RUN_AS_NODE: "1", CLAUDECODE: "1", FOO: "bar" },
          { T3CODE_PROJECT_ROOT: "/p" },
        ),
        timeoutSeconds: 10,
        maxOutputBytes: 65_536,
        outputMode: "truncate",
      });
      expect(output.stdout.trim()).toBe("unset unset unset bar /p");
    }),
  );
});

import { GitCommandError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { GitVcsDriver } from "../../vcs/GitVcsDriver.ts";
import { runtimeHostLabel } from "../runtimePathCheck.ts";
import { GitOnHost, GitRuntimeRouterSlot } from "./RuntimeGitRouter.ts";

type Driver = GitVcsDriver["Service"];

const CHECK_OPERATION = "GitVcsDriver.createWorktree.runtimeCheck";

const listedWorktrees = (stdout: string) =>
  stdout.split("\0\0").flatMap((record) => {
    const [header, ...fields] = record.split("\0");
    if (!header?.startsWith("worktree ")) return [];
    return [
      {
        worktree: header.slice("worktree ".length),
        prunable: fields.some((field) => field === "prunable" || field.startsWith("prunable ")),
      },
    ];
  });

/**
 * A runtime that cannot see a new worktree's folder makes git inside it report the registration
 * as prunable. Answers the user-facing detail when the folder is not usable, or `undefined` when
 * it is fine or `cwd` is not a project that runs git in a runtime.
 */
export const runtimeWorktreeProblem = Effect.fn("runtimeWorktreeProblem")(function* <E>(input: {
  readonly cwd: string;
  readonly worktreePath: string;
  readonly listWorktrees: (cwd: string) => Effect.Effect<string, E>;
}) {
  const router = (yield* GitRuntimeRouterSlot).current;
  const project = router === undefined ? undefined : yield* router.routedProject(input.cwd);
  if (project === undefined) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostLabel = runtimeHostLabel(yield* HostProcess.Platform);
  const { worktreePath } = input;

  const realPathOrSelf = (target: string) =>
    fs.realPath(target).pipe(Effect.orElseSucceed(() => target));

  const findProblem = Effect.gen(function* () {
    if (
      !(yield* fs.exists(path.join(worktreePath, ".git")).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return "missing";
    }
    const listed = yield* input.listWorktrees(input.cwd);
    const expected = yield* realPathOrSelf(worktreePath);
    for (const entry of listedWorktrees(listed)) {
      if ((yield* realPathOrSelf(entry.worktree)) === expected) {
        return entry.prunable ? "listed as prunable" : undefined;
      }
    }
    return "missing";
  });

  const problem = yield* findProblem;
  if (problem === undefined) return undefined;
  return `The new worktree can't be used in ${project.runtimeName}: the worktree folder is ${problem} for the project folder ${project.projectRoot}. ${hostLabel} path: ${worktreePath}. Add a bind mount for ${path.dirname(worktreePath)} to the runtime's container config and rebuild it, or add a path map entry to ${project.runtimeName}'s runtime settings.`;
});

export const withRuntimeWorktreeCheck = Effect.fn("withRuntimeWorktreeCheck")(function* (
  git: Driver,
) {
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const platform = yield* HostProcess.Platform;
  const createWorktree: Driver["createWorktree"] = Effect.fn("createWorktree")(
    function* (input, options) {
      const router = (yield* GitRuntimeRouterSlot).current;
      const project = router === undefined ? undefined : yield* router.routedProject(input.cwd);
      if (project === undefined) return yield* git.createWorktree(input, options);

      const created = yield* git.createWorktree(input, { ...options, fastCheckout: false });
      const worktreePath = created.worktree.path;
      const detail = yield* runtimeWorktreeProblem({
        cwd: input.cwd,
        worktreePath,
        listWorktrees: (cwd) =>
          git
            .execute({
              operation: CHECK_OPERATION,
              cwd,
              args: ["worktree", "list", "--porcelain", "-z"],
            })
            .pipe(
              Effect.provideService(GitOnHost, true),
              Effect.map((listed) => listed.stdout),
            ),
      }).pipe(
        Effect.provideContext(context),
        Effect.provideService(HostProcess.Platform, platform),
      );
      if (detail === undefined) return created;
      yield* git
        .removeWorktree({ cwd: input.cwd, path: worktreePath, force: true })
        .pipe(Effect.ignore);
      return yield* new GitCommandError({
        operation: CHECK_OPERATION,
        command: "git worktree list",
        cwd: input.cwd,
        detail,
      });
    },
  );

  return createWorktree;
});

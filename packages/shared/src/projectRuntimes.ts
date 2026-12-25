import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import {
  PROJECT_RUNTIME_EXEC_FAILED_CODE,
  PROJECT_RUNTIME_PATH_CHECK_FAILED_CODE,
  PROJECT_RUNTIME_START_FAILED_CODE,
  PROJECT_RUNTIME_START_NOT_APPROVED_CODE,
  type ProjectRuntimeConfig,
  type ProjectRuntimePanel,
  type ProjectRuntimePathMapEntry,
  type ProjectRuntimeRoutes,
} from "@t3tools/contracts/projectRuntimes";
import { fileBasename, isPosixAbsolutePath } from "./path.ts";

const PROJECT_RUNTIME_PLACEHOLDERS = [
  "projectRoot",
  "cwd",
  "name",
  "hostPath",
  "runtimePath",
  "threadId",
  "runtimeId",
  "rowId",
  "rowLabel",
  "sectionId",
] as const;
export type ProjectRuntimePlaceholder = (typeof PROJECT_RUNTIME_PLACEHOLDERS)[number];

const RUNTIME_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex", "pi"]);

export function projectRuntimeSupportsDriver(driver: string | undefined): boolean {
  return driver !== undefined && RUNTIME_DRIVERS.has(driver);
}

export function projectRuntimeRoutes(
  runtime: Pick<ProjectRuntimeConfig, "routes">,
): Required<ProjectRuntimeRoutes> {
  return {
    agents: runtime.routes?.agents ?? true,
    terminal: runtime.routes?.terminal ?? true,
    git: runtime.routes?.git ?? "all",
    gitWhenStopped: runtime.routes?.gitWhenStopped ?? "host",
  };
}

export function projectRuntimeExecModes(runtime: Pick<ProjectRuntimeConfig, "exec">): {
  readonly cwd: "inner" | "args";
  readonly env: "inner" | { readonly flag: string };
} {
  return { cwd: runtime.exec.cwd ?? "inner", env: runtime.exec.env ?? "inner" };
}

export type ExpandedProjectRuntimeArgs =
  | { readonly _tag: "Expanded"; readonly args: ReadonlyArray<string> }
  | { readonly _tag: "Missing"; readonly placeholders: ReadonlyArray<ProjectRuntimePlaceholder> };

const KNOWN_PLACEHOLDERS: ReadonlySet<string> = new Set(PROJECT_RUNTIME_PLACEHOLDERS);
const PLACEHOLDER_PATTERN = /\{([A-Za-z]+)\}/g;

/**
 * Replaces `{name}` placeholders inside each arg, never splitting or joining args and never using
 * a shell. `{projectRoot}` and `{hostPath}` are host paths; `{cwd}` and `{runtimePath}` are
 * runtime-side paths, so map them with `toRuntimePath` first. Other braces, such as Go templates,
 * pass through.
 */
export function expandProjectRuntimeArgs(
  args: ReadonlyArray<string>,
  values: Partial<Record<ProjectRuntimePlaceholder, string>>,
): ExpandedProjectRuntimeArgs {
  const missing = new Set<ProjectRuntimePlaceholder>();
  const expanded = args.map((arg) =>
    arg.replace(PLACEHOLDER_PATTERN, (match, name: string) => {
      if (!KNOWN_PLACEHOLDERS.has(name)) return match;
      const value = values[name as ProjectRuntimePlaceholder];
      if (value === undefined) {
        missing.add(name as ProjectRuntimePlaceholder);
        return match;
      }
      return value;
    }),
  );
  return missing.size > 0
    ? { _tag: "Missing", placeholders: [...missing] }
    : { _tag: "Expanded", args: expanded };
}

export const projectRuntimeExecPlaceholderMessage = (
  displayName: string,
  placeholders: ReadonlyArray<ProjectRuntimePlaceholder>,
) =>
  `${displayName}: exec args can't use ${placeholders.map((name) => `{${name}}`).join(", ")}. Exec args can use only {projectRoot}, {cwd}, and {name}.`;

/** Exec args are filled per launch, when only the project and the launch's folder are known. */
export function projectRuntimeExecPlaceholderProblem(
  runtime: Pick<ProjectRuntimeConfig, "displayName" | "exec">,
): string | undefined {
  const expanded = expandProjectRuntimeArgs(
    [...runtime.exec.args, ...(runtime.exec.ttyArgs ?? [])],
    { projectRoot: "", cwd: "", name: "" },
  );
  return expanded._tag === "Missing"
    ? projectRuntimeExecPlaceholderMessage(runtime.displayName, expanded.placeholders)
    : undefined;
}

export const PROJECT_RUNTIME_HOST_COMMAND_PLACEHOLDERS = [
  "projectRoot",
  "cwd",
  "name",
  "threadId",
  "runtimeId",
] as const satisfies ReadonlyArray<ProjectRuntimePlaceholder>;

const hostCommandAllowedList = () => {
  const names = PROJECT_RUNTIME_HOST_COMMAND_PLACEHOLDERS.map((name) => `{${name}}`);
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
};

export function projectRuntimeHostCommandPlaceholderProblem(
  runtime: Pick<ProjectRuntimeConfig, "displayName" | "hostCommands">,
): string | undefined {
  const empty = Object.fromEntries(
    PROJECT_RUNTIME_HOST_COMMAND_PLACEHOLDERS.map((name) => [name, ""]),
  );
  for (const [name, command] of Object.entries(runtime.hostCommands ?? {})) {
    const expanded = expandProjectRuntimeArgs(command.args, empty);
    if (expanded._tag === "Missing") {
      return `${runtime.displayName}: host command "${name}" can't use ${expanded.placeholders.map((placeholder) => `{${placeholder}}`).join(", ")}. Host commands can use only ${hostCommandAllowedList()}.`;
    }
  }
  return undefined;
}

/** `cwd` is a host path; it is mapped into the runtime only when `pathMap` is given. */
export function projectRuntimePlaceholderValues(
  projectRoot: string,
  pathMap: ReadonlyArray<ProjectRuntimePathMapEntry> | undefined,
  cwd?: string,
): Partial<Record<ProjectRuntimePlaceholder, string>> {
  return {
    projectRoot,
    name: fileBasename(projectRoot),
    ...(cwd === undefined ? {} : { cwd: toRuntimePath(pathMap, cwd) }),
  };
}

/** The panel's rows differ per thread only when its command receives the thread id. */
export const panelUsesThreadId = (panel: Pick<ProjectRuntimePanel, "args">) =>
  panel.args.some((arg) => arg.includes("{threadId}"));

const PROJECT_PLACEHOLDERS = ["projectRoot", "cwd", "name", "hostPath", "runtimePath", "threadId"];

/** A host panel that names no project or thread gives every project the same rows, so one poll serves all. */
export const panelIsShared = (panel: Pick<ProjectRuntimePanel, "args" | "runIn">) =>
  panel.runIn === "host" &&
  !panel.args.some((arg) => PROJECT_PLACEHOLDERS.some((name) => arg.includes(`{${name}}`)));

const trimTrailingSlashes = (path: string) => {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.length === 0 && path.startsWith("/") ? "" : trimmed;
};

const isWithinPrefix = (path: string, prefix: string) =>
  path === prefix || path.startsWith(`${prefix}/`);

function rewriteByLongestPrefix(
  pathMap: ReadonlyArray<ProjectRuntimePathMapEntry> | undefined,
  path: string,
  from: "hostPath" | "runtimePath",
  to: "hostPath" | "runtimePath",
): string {
  let best: { readonly from: string; readonly to: string } | undefined;
  for (const entry of pathMap ?? []) {
    const prefix = trimTrailingSlashes(entry[from]);
    if (isWithinPrefix(path, prefix) && (best === undefined || prefix.length > best.from.length)) {
      best = { from: prefix, to: trimTrailingSlashes(entry[to]) };
    }
  }
  if (best === undefined) return path;
  return `${best.to}${path.slice(best.from.length)}` || "/";
}

// Runtime ids can come from t3.json, so an id like "__proto__" must not reach Object.prototype.
export function projectRuntimeById<T>(
  runtimes: Readonly<Record<string, T>> | undefined,
  runtimeId: string,
): T | undefined {
  return runtimes !== undefined && Object.hasOwn(runtimes, runtimeId)
    ? runtimes[runtimeId]
    : undefined;
}

export function hasProjectRuntimes(runtimes: Readonly<Record<string, unknown>> | undefined) {
  return runtimes !== undefined && Object.keys(runtimes).length > 0;
}

export function toRuntimePath(
  pathMap: ReadonlyArray<ProjectRuntimePathMapEntry> | undefined,
  hostPath: string,
): string {
  return rewriteByLongestPrefix(pathMap, hostPath, "hostPath", "runtimePath");
}

export function pathMapCovers(
  pathMap: ReadonlyArray<ProjectRuntimePathMapEntry> | undefined,
  hostPath: string,
): boolean {
  return (pathMap ?? []).some((entry) =>
    isWithinPrefix(hostPath, trimTrailingSlashes(entry.hostPath)),
  );
}

export function toHostPath(
  pathMap: ReadonlyArray<ProjectRuntimePathMapEntry> | undefined,
  runtimePath: string,
): string {
  return rewriteByLongestPrefix(pathMap, runtimePath, "runtimePath", "hostPath");
}

export function projectRuntimePathMapProblems(
  displayName: string,
  pathMap: ReadonlyArray<ProjectRuntimePathMapEntry> | undefined,
): ReadonlyArray<string> {
  const entries = pathMap ?? [];
  const problems: string[] = [];
  for (const entry of entries) {
    for (const [side, value] of [
      ["host", entry.hostPath],
      ["runtime", entry.runtimePath],
    ] as const) {
      if (!isPosixAbsolutePath(value)) {
        problems.push(
          `${displayName}: path map ${side} path "${value}" must be an absolute POSIX path such as /home/me/work. Fix the path or remove the entry.`,
        );
      }
    }
  }
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i]!.hostPath;
      const b = entries[j]!.hostPath;
      const trimmedA = trimTrailingSlashes(a);
      const trimmedB = trimTrailingSlashes(b);
      if (isWithinPrefix(trimmedA, trimmedB) || isWithinPrefix(trimmedB, trimmedA)) {
        problems.push(
          `${displayName}: path map host paths "${a}" and "${b}" overlap. Each host folder can appear in one entry only; remove or merge one of them.`,
        );
      }
    }
  }
  return problems;
}

const REPEAT_PROBLEM = (displayName: string) =>
  `${displayName}: the running pattern repeats a repeated group, which can hang T3 Code. Simplify the pattern.`;

/** Reads the quantifier that starts at `index`; true when it can repeat its atom more than once. */
const quantifierRepeatsMany = (pattern: string, index: number): boolean => {
  const char = pattern[index];
  if (char === "*" || char === "+") return true;
  if (char !== "{") return false;
  const quantifier = /^\{(\d+)(?:(,)(\d*))?\}/.exec(pattern.slice(index));
  if (quantifier === null || quantifier[2] === undefined) return false;
  return quantifier[3] === "" || Number(quantifier[3]) > 1;
};

/**
 * A structural check, not a full regex parse: it rejects the shapes that make a running-pattern
 * test take exponential time on a long status output.
 */
export function projectRuntimeRunningPatternProblem(
  displayName: string,
  pattern: string,
): string | undefined {
  const groups: Array<{ hasRepeat: boolean }> = [];
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index]!;
    if (char === "\\") {
      const next = pattern[index + 1] ?? "";
      if (/[1-9]/.test(next) || (next === "k" && pattern[index + 2] === "<")) {
        return `${displayName}: the running pattern uses a backreference, which can hang T3 Code. Remove it.`;
      }
      index += 2;
      continue;
    }
    if (char === "[") {
      index += 1;
      if (pattern[index] === "^") index += 1;
      while (index < pattern.length && pattern[index] !== "]") {
        index += pattern[index] === "\\" ? 2 : 1;
      }
      index += 1;
      continue;
    }
    if (char === "(") {
      groups.push({ hasRepeat: false });
    } else if (char === ")") {
      const group = groups.pop();
      const repeated = quantifierRepeatsMany(pattern, index + 1);
      if (group?.hasRepeat === true && repeated) return REPEAT_PROBLEM(displayName);
      const parent = groups.at(-1);
      if (parent !== undefined && (group?.hasRepeat === true || repeated)) parent.hasRepeat = true;
    } else if (char === "*" || char === "+" || char === "{") {
      const parent = groups.at(-1);
      if (parent !== undefined) parent.hasRepeat = true;
    }
    index += 1;
  }
  return undefined;
}

const RETRYABLE_PROJECT_RUNTIME_FAILURE_CODES: ReadonlySet<string> = new Set([
  PROJECT_RUNTIME_START_NOT_APPROVED_CODE,
  PROJECT_RUNTIME_START_FAILED_CODE,
  PROJECT_RUNTIME_EXEC_FAILED_CODE,
  PROJECT_RUNTIME_PATH_CHECK_FAILED_CODE,
]);

export const isProjectRuntimeRetryableFailure = (
  failure: Pick<OrchestrationV2ProviderFailure, "code"> | null,
): boolean => failure?.code != null && RETRYABLE_PROJECT_RUNTIME_FAILURE_CODES.has(failure.code);

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import {
  RuntimePanelError,
  type RuntimePanelActionInput,
  type RuntimePanelCounts,
  RuntimePanelResult,
  RuntimePanelRow,
  RuntimePanelState,
  RuntimePanelSubscriptionInput,
  RuntimePanelSummaryItem,
} from "@t3tools/contracts/projectRuntimePanels";
import type {
  ProjectRuntimeConfig,
  ProjectRuntimeId,
  ProjectRuntimePanelAction,
  ProjectRuntimePathMapEntry,
} from "@t3tools/contracts/projectRuntimes";
import type { RuntimeProjectState } from "@t3tools/contracts/projectRuntimeState";
import {
  expandProjectRuntimeArgs,
  projectRuntimeById,
  projectRuntimePlaceholderValues,
} from "@t3tools/shared/projectRuntimes";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import type { UsageTone } from "../chat/ThreadDetailsUsage";
import type { ProjectRuntimeView } from "./useProjectRuntime";

export { panelUsesThreadId } from "@t3tools/shared/projectRuntimes";

/** Always carries the thread, since an action may use `{threadId}` on a panel that doesn't. */
export const runtimePanelActionInput = (
  input: RuntimePanelSubscriptionInput,
  action: Pick<RuntimePanelActionInput, "sectionId" | "rowId" | "actionId"> & {
    readonly threadId: ThreadId;
  },
): RuntimePanelActionInput => ({ ...input, ...action });

const roundTenth = (value: number) => Math.round(value * 10) / 10;

export function summaryFill(item: RuntimePanelSummaryItem): number | null {
  if (typeof item.value !== "number" || item.max === undefined || item.max <= 0) return null;
  return Math.min(100, Math.max(0, (item.value / item.max) * 100));
}

export const summaryTone = (state: RuntimePanelState): UsageTone =>
  state === "failed" ? "error" : state === "queued" ? "warning" : null;

export function formatSummaryValue(item: RuntimePanelSummaryItem): string {
  if (typeof item.value !== "number") return item.value;
  const value = String(roundTenth(item.value));
  const unit = item.unit === undefined ? "" : ` ${item.unit}`;
  return item.max === undefined ? `${value}${unit}` : `${value} / ${roundTenth(item.max)}${unit}`;
}

export const ROW_DOT_CLASS_NAME: Record<RuntimePanelState, string> = {
  running: "bg-info",
  queued: "bg-warning",
  ok: "bg-success",
  failed: "bg-destructive",
  cancelled: "bg-muted-foreground/40",
  info: "bg-muted-foreground/40",
};

export type RowTimeSource =
  | { readonly kind: "estimate"; readonly seconds: number }
  | { readonly kind: "elapsed"; readonly since: string }
  | { readonly kind: "ago"; readonly at: string }
  | null;

export function rowTimeSource(row: RuntimePanelRow): RowTimeSource {
  if (row.state === "queued" && row.estimateSeconds !== undefined) {
    return { kind: "estimate", seconds: Math.round(row.estimateSeconds) };
  }
  if (row.state === "running" && row.startedAt !== undefined) {
    return { kind: "elapsed", since: row.startedAt };
  }
  if (row.endedAt !== undefined) return { kind: "ago", at: row.endedAt };
  return null;
}

/** The panel whose counts thread details and the sidebar show. */
export const queueCountsPanel = (config: ProjectRuntimeConfig | undefined) =>
  config?.panels?.find((panel) => panel.showInThreadDetails === true);

export function threadQueueCount(
  counts: RuntimePanelCounts,
  threadIds: ReadonlyArray<string>,
  state: "running" | "queued",
): number {
  let total = 0;
  for (const threadId of threadIds) total += counts.threads?.[threadId]?.[state] ?? 0;
  return total;
}

/** The given threads' share when the panel's rows name threads, else the whole panel. */
export function threadDetailsQueueCounts(
  counts: RuntimePanelCounts,
  threadIds: ReadonlyArray<string>,
): { readonly running: number; readonly queued: number } {
  if (counts.threads === undefined) return counts;
  return {
    running: threadQueueCount(counts, threadIds, "running"),
    queued: threadQueueCount(counts, threadIds, "queued"),
  };
}

export const hasThreadRows = (result: RuntimePanelResult) =>
  result.sections.some((section) => section.rows.some((row) => row.threadId !== undefined));

export function filterResultForThreads(
  result: RuntimePanelResult,
  threadIds: ReadonlyArray<string> | null,
): { readonly sections: RuntimePanelResult["sections"]; readonly empty: boolean } {
  if (threadIds === null) {
    return { sections: result.sections, empty: false };
  }
  const sections = result.sections
    .map((section) => ({
      ...section,
      rows: section.rows.filter(
        (row) => row.threadId !== undefined && threadIds.includes(row.threadId),
      ),
    }))
    .filter((section) => section.rows.length > 0);
  return { sections, empty: sections.length === 0 };
}

export function projectRuntimeView(
  pushed: RuntimeProjectState,
  runtimes: Readonly<Record<string, ProjectRuntimeConfig>> | undefined,
): ProjectRuntimeView {
  const config = projectRuntimeById(runtimes, pushed.runtimeId);
  return {
    runtimeId: pushed.runtimeId,
    displayName: config?.displayName ?? pushed.runtimeId,
    state: pushed.state,
    source: pushed.source,
    since: pushed.since,
    message: pushed.message,
    progress: pushed.progress,
    pathCheck: pushed.pathCheck,
    stoppedBy: pushed.stoppedBy,
    config,
  };
}

export function runtimeLifecycleAction(
  view: Pick<ProjectRuntimeView, "state" | "config">,
): "start" | "retry" | "stop" | "starting" | null {
  if (view.config === undefined) return null;
  switch (view.state) {
    case "stopped":
      return "start";
    case "error":
      return "retry";
    case "running":
      return view.config.stop === undefined ? null : "stop";
    case "starting":
      return "starting";
  }
}

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
};

export function discoveredServerLabel(
  server: Pick<DiscoveredLocalServer, "port" | "runtime">,
): string {
  const runtimeUrl = server.runtime?.url;
  return (runtimeUrl === undefined ? null : hostOf(runtimeUrl)) ?? `localhost:${server.port}`;
}

const quoteArg = (arg: string) => (/[\s"']/u.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg);

export function panelActionConfirm(input: {
  readonly action: ProjectRuntimePanelAction;
  readonly row: RuntimePanelRow;
  readonly sectionId: string;
  readonly threadId: ThreadId;
  readonly runtimeId: ProjectRuntimeId;
  readonly workspaceRoot: string;
  readonly worktreePath: string | null;
  readonly pathMap: ReadonlyArray<ProjectRuntimePathMapEntry> | undefined;
}): { readonly question: string | null; readonly command: string } {
  const { action } = input;
  const cwd = input.worktreePath ?? input.workspaceRoot;
  const base = projectRuntimePlaceholderValues(
    input.workspaceRoot,
    action.runIn === "runtime" ? input.pathMap : undefined,
    cwd,
  );
  const values = {
    ...base,
    runtimeId: input.runtimeId,
    rowId: input.row.id,
    rowLabel: input.row.label,
    sectionId: input.sectionId,
    threadId: input.threadId,
  };
  const args = expandProjectRuntimeArgs(action.args, values);
  const command = (args._tag === "Expanded" ? args.args : action.args).map(quoteArg).join(" ");
  if (action.confirm === undefined) return { question: null, command };
  const confirm = expandProjectRuntimeArgs([action.confirm], values);
  return { question: confirm._tag === "Expanded" ? confirm.args[0]! : null, command };
}

export function uniqueKeys(ids: ReadonlyArray<string>): ReadonlyArray<string> {
  const used = new Set(ids);
  const seen = new Set<string>();
  return ids.map((id) => {
    if (!seen.has(id)) {
      seen.add(id);
      return id;
    }
    let n = 2;
    while (used.has(`${id}#${n}`)) n += 1;
    const key = `${id}#${n}`;
    used.add(key);
    return key;
  });
}

const isRuntimePanelError = Schema.is(RuntimePanelError);

export function runtimePanelErrorText(
  error: unknown,
  resolve: MessageResolver = mSource,
): string | null {
  if (!isRuntimePanelError(error)) return null;
  switch (error.reason) {
    case "panel-failed":
      return resolve(
        msg(
          "The panel's last refresh failed, so its rows may be out of date. Try again once it refreshes.",
        ),
      );
    case "unsafe-row":
      return resolve(
        msg(
          'T3 Code won\'t run this action: a value from the row starts with "-", so the command could read it as an option.',
        ),
      );
    case "thread-mismatch":
      return resolve(msg("This thread belongs to another project, so the panel can't run for it."));
    default:
      return null;
  }
}

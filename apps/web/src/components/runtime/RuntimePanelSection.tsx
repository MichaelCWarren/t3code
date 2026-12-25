import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RuntimePanelRow, RuntimePanelUpdate } from "@t3tools/contracts/projectRuntimePanels";
import type {
  ProjectRuntimeId,
  ProjectRuntimePanel,
  ProjectRuntimePanelAction,
  ProjectRuntimePathMapEntry,
} from "@t3tools/contracts/projectRuntimes";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { runtimePanelEnvironment } from "../../state/runtimePanels";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { UsageRow } from "../chat/ThreadDetailsUsage";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  ROW_DOT_CLASS_NAME,
  filterResultForThreads,
  formatSummaryValue,
  hasThreadRows,
  panelActionConfirm,
  rowTimeSource,
  runtimePanelActionInput,
  runtimePanelErrorText,
  summaryFill,
  summaryTone,
  uniqueKeys,
  type RowTimeSource,
} from "./runtimePanel.logic";
import { useThreadAndChildIds } from "./RuntimeQueueCounts";
import { confirmRuntimeAction } from "./useRuntimeControls";
import {
  runtimePanelSubscriptionInput,
  useRuntimePanelOnScreen,
} from "./useRuntimePanelSubscription";

const IDLE_PANEL_ATOM = Atom.make(AsyncResult.initial<RuntimePanelUpdate, never>()).pipe(
  Atom.withLabel("runtime-panel:idle"),
);

function RowTime(props: { readonly source: Exclude<RowTimeSource, null> }) {
  const { source } = props;
  const relative = useRelativeTimeState(
    source.kind === "elapsed" ? source.since : source.kind === "ago" ? source.at : null,
  );
  const text =
    source.kind === "estimate"
      ? `~${source.seconds}s`
      : relative.status === "relative"
        ? relative.value
        : null;
  return text === null ? null : (
    <span className="ml-auto shrink-0 pl-2 text-2xs text-muted-foreground tabular-nums">
      {text}
    </span>
  );
}

type RunRowAction = (input: {
  readonly sectionId: string;
  readonly row: RuntimePanelRow;
  readonly actionId: string;
  readonly action: ProjectRuntimePanelAction;
  readonly setBusy: (busy: boolean) => void;
}) => Promise<string | null>;

function PanelRow(props: {
  readonly sectionId: string;
  readonly row: RuntimePanelRow;
  readonly panel: ProjectRuntimePanel;
  readonly canRunActions: boolean;
  readonly runAction: RunRowAction;
}) {
  const { row, panel, sectionId } = props;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const timeSource = rowTimeSource(row);
  const actions = props.canRunActions
    ? (row.actions ?? []).flatMap((actionId) => {
        const action = panel.actions?.[actionId];
        return action === undefined ? [] : [{ actionId, action }];
      })
    : [];
  return (
    <li className="group/row flex min-w-0 flex-col border-t border-border/65 py-1">
      <div className="flex min-w-0 items-center gap-2">
        <span className={cn("size-1.5 shrink-0 rounded-full", ROW_DOT_CLASS_NAME[row.state])} />
        <span className="min-w-0 max-w-[60%] truncate font-mono text-2xs">{row.label}</span>
        {row.detail === undefined ? null : (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{row.detail}</span>
        )}
        {actions.length === 0 ? null : (
          <span className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100">
            {actions.map(({ actionId, action }) => (
              <Button
                key={actionId}
                variant="ghost-muted"
                size="xs"
                disabled={busy}
                onClick={async () => {
                  setFailure(null);
                  setFailure(await props.runAction({ sectionId, row, actionId, action, setBusy }));
                }}
              >
                {busy ? <Spinner /> : null}
                {action.label}
              </Button>
            ))}
          </span>
        )}
        {timeSource === null ? null : <RowTime source={timeSource} />}
      </div>
      {failure === null ? null : <p className="pl-3.5 text-destructive">{failure}</p>}
    </li>
  );
}

/** Subscribes only while the tab is on screen: the server runs the panel's command for no one else. */
export function RuntimePanelSection(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly runtimeId: ProjectRuntimeId;
  readonly threadId: ThreadId;
  readonly panel: ProjectRuntimePanel;
  readonly visible: boolean;
  readonly workspaceRoot: string | undefined;
  readonly worktreePath: string | null;
  readonly pathMap: ReadonlyArray<ProjectRuntimePathMapEntry> | undefined;
}) {
  const { environmentId, projectId, runtimeId, threadId, panel } = props;
  const gt = useGT();
  const m = useMessages();
  const active = useRuntimePanelOnScreen(props.visible);
  const input = runtimePanelSubscriptionInput({ projectId, runtimeId, threadId, panel });
  const result = useAtomValue(
    active ? runtimePanelEnvironment.panel({ environmentId, input }) : IDLE_PANEL_ATOM,
  );
  const runAction = useAtomCommand(runtimePanelEnvironment.runAction);
  const canRunActions = useAtomValue(
    runtimePanelEnvironment.runAction.permissionAtom(environmentId),
  );
  const threadIds = useThreadAndChildIds(scopeThreadRef(environmentId, threadId));
  const [showAll, setShowAll] = useState(false);

  const update = AsyncResult.isSuccess(result) ? result.value : null;
  const streamError = AsyncResult.isFailure(result)
    ? (() => {
        const cause = Cause.squash(result.cause);
        return (
          runtimePanelErrorText(cause, m) ??
          thrownErrorMessage(cause, m) ??
          gt`Could not reach the panel`
        );
      })()
    : null;
  const error = update?.error ?? streamError;
  const panelResult = update?.result ?? null;
  const lastGood = useRelativeTimeState(update?.resultAt ?? null);
  const filterable = panelResult !== null && hasThreadRows(panelResult);
  const view =
    panelResult === null
      ? null
      : filterResultForThreads(panelResult, filterable && !showAll ? threadIds : null);

  const summaryKeys = uniqueKeys(panelResult?.summary.map((item) => item.label) ?? []);
  const sectionKeys = uniqueKeys(view?.sections.map((section) => section.id) ?? []);
  const rowKeys = (view?.sections ?? []).map((section) =>
    uniqueKeys(section.rows.map((row) => row.id)),
  );

  const perform: RunRowAction = async ({ sectionId, row, actionId, action, setBusy }) => {
    const { question, command } =
      props.workspaceRoot === undefined
        ? { question: null, command: action.args.join(" ") }
        : panelActionConfirm({
            action,
            row,
            sectionId,
            threadId,
            runtimeId,
            workspaceRoot: props.workspaceRoot,
            worktreePath: props.worktreePath,
            pathMap: props.pathMap,
          });
    const text = `${question ?? m(msg`${{ label: action.label }} ${{ rowLabel: row.label }}?`)}\n\n${m(msg`Runs: ${{ command }}`)}`;
    if (!(await confirmRuntimeAction(text, action.destructive === true))) return null;
    setBusy(true);
    const outcome = await runAction({
      environmentId,
      input: runtimePanelActionInput(input, { threadId, sectionId, rowId: row.id, actionId }),
    }).finally(() => setBusy(false));
    if (outcome._tag === "Failure") {
      if (isAtomCommandInterrupted(outcome)) return null;
      const failure = squashAtomCommandFailure(outcome);
      return (
        runtimePanelErrorText(failure, m) ??
        thrownErrorMessage(failure, m) ??
        m(msg("The action failed"))
      );
    }
    return outcome.value._tag === "Succeeded" ? null : outcome.value.message;
  };

  return (
    <ThreadDetailsSection
      headingId={`runtime-panel-${panel.id}-heading`}
      title={panel.title}
      actions={
        filterable ? (
          <ToggleGroup
            aria-label={gt`Show rows for`}
            variant="segmented"
            value={[showAll ? "all" : "thread"]}
            onValueChange={(value) => {
              if (value[0] === "all" || value[0] === "thread") setShowAll(value[0] === "all");
            }}
          >
            <ToggleGroupItem value="thread">
              <T>This thread</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="all">
              <T>All</T>
            </ToggleGroupItem>
          </ToggleGroup>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-1.5 px-2.5 text-xs">
        {error !== null ? (
          <p className="text-destructive">
            {lastGood.status === "relative"
              ? gt`Panel command failed: ${{ error }} · last good ${{ ago: lastGood.label }}`
              : gt`Panel command failed: ${{ error }}`}
          </p>
        ) : null}
        {view === null && error === null ? (
          <p className="text-muted-foreground">
            <T>Loading…</T>
          </p>
        ) : null}
        {panelResult !== null && panelResult.summary.length > 0 ? (
          <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3">
            {panelResult.summary.map((item, index) => {
              const value = formatSummaryValue(item);
              return (
                <UsageRow
                  key={summaryKeys[index]}
                  label={item.label}
                  fill={summaryFill(item)}
                  tone={summaryTone(item.state)}
                  value={value}
                  tooltip={<span className="text-foreground">{`${item.label}: ${value}`}</span>}
                  muted
                />
              );
            })}
          </div>
        ) : null}
        {view?.empty ? (
          <p className="text-muted-foreground">
            <T>Nothing for this thread</T>
          </p>
        ) : null}
        {view?.sections.map((section, sectionIndex) => (
          <div key={sectionKeys[sectionIndex]} className="flex min-w-0 flex-col">
            {view.sections.length > 1 ? (
              <span className="pb-0.5 text-2xs text-muted-foreground">{section.title}</span>
            ) : null}
            <ul className="flex min-w-0 flex-col">
              {section.rows.map((row, rowIndex) => (
                <PanelRow
                  key={rowKeys[sectionIndex]?.[rowIndex]}
                  sectionId={section.id}
                  row={row}
                  panel={panel}
                  canRunActions={canRunActions && error === null}
                  runAction={perform}
                />
              ))}
            </ul>
          </div>
        ))}
      </div>
    </ThreadDetailsSection>
  );
}

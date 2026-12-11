import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ProjectRuntimeId,
  type ProjectRuntimePanel,
  type RuntimeStoppedBy,
  type ScopedProjectRef,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { useRightPanelStore } from "../../rightPanelStore";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { runtimePanelEnvironment } from "../../state/runtimePanels";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ComposerControl } from "../chat/ComposerControl";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { RuntimeIcon, runtimeStateLabel } from "./RuntimeIcon";
import { IDLE_COUNTS_ATOM, QueueCounts } from "./RuntimeQueueCounts";
import {
  queueCountsPanel,
  runtimeLifecycleAction,
  threadDetailsQueueCounts,
} from "./runtimePanel.logic";
import type { ProjectRuntimeView } from "./useProjectRuntime";
import { useRuntimeControls } from "./useRuntimeControls";
import {
  runtimePanelSubscriptionInput,
  useRuntimePanelOnScreen,
} from "./useRuntimePanelSubscription";

function PanelCounts(props: {
  readonly projectRef: ScopedProjectRef;
  readonly runtimeId: string;
  readonly threadId: ThreadId;
  readonly panel: ProjectRuntimePanel;
}) {
  const gt = useGT();
  const onScreen = useRuntimePanelOnScreen(true);
  const input = runtimePanelSubscriptionInput({
    projectId: props.projectRef.projectId,
    runtimeId: ProjectRuntimeId.make(props.runtimeId),
    threadId: props.threadId,
    panel: props.panel,
  });
  const result = useAtomValue(
    onScreen
      ? runtimePanelEnvironment.panelCounts({
          environmentId: props.projectRef.environmentId,
          input,
        })
      : IDLE_COUNTS_ATOM,
  );
  const failed =
    AsyncResult.isFailure(result) ||
    (AsyncResult.isSuccess(result) &&
      typeof result.value.error === "string" &&
      result.value.error.length > 0);
  if (failed) {
    const failedLabel = gt`${{ panel: props.panel.title }}: panel command failed`;
    return (
      <SharedTooltipTrigger
        render={
          <span
            role="img"
            aria-label={failedLabel}
            className="pointer-events-auto flex shrink-0 items-center text-destructive"
          />
        }
        label={failedLabel}
      >
        <TriangleAlertIcon aria-hidden className="size-3" />
      </SharedTooltipTrigger>
    );
  }
  if (!AsyncResult.isSuccess(result)) return null;
  const { running, queued } = threadDetailsQueueCounts(result.value, props.threadId);
  return <QueueCounts running={running} queued={queued} panelTitle={props.panel.title} />;
}

export function RuntimeStoppedByNote(props: { readonly stoppedBy: RuntimeStoppedBy }) {
  return (
    <p className="text-2xs text-muted-foreground">
      {props.stoppedBy === "person" ? (
        <T>
          Stopped by a person. T3 Code won't start it on its own until someone starts it or sends a
          message in this project.
        </T>
      ) : (
        <T>
          Stopped by an agent. T3 Code won't start it on its own until someone starts it or sends a
          message in this project.
        </T>
      )}
    </p>
  );
}

/** What a start is doing: how long ago it began and the start command's newest output line. */
export function RuntimeStartProgress(props: {
  readonly since: string;
  readonly progress: string | undefined;
}) {
  const gt = useGT();
  const started = useRelativeTimeState(props.since);
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-2xs text-muted-foreground">
      {started.status === "relative" ? <p>{gt`Started ${{ ago: started.label }}`}</p> : null}
      <p className="line-clamp-2 font-mono break-all">{props.progress ?? gt`No output yet`}</p>
    </div>
  );
}

/**
 * The runtime a project runs in, with its Run in choices and Start. `details` is the thread details
 * row; `composer` is the chip under the composer, where only the icon color shows the state.
 */
export function RuntimeControl(props: {
  readonly projectRef: ScopedProjectRef;
  readonly threadId: ThreadId;
  readonly runtime: ProjectRuntimeView;
  readonly display: "details" | "composer";
}) {
  const gt = useGT();
  const messages = useMessages();
  const controls = useRuntimeControls(props.projectRef);
  const [open, setOpen] = useState(false);
  const state = props.runtime.config === undefined ? "error" : props.runtime.state;
  const stateLabel = runtimeStateLabel(state, messages);
  const lifecycle = runtimeLifecycleAction(props.runtime);
  const countsPanel = queueCountsPanel(props.runtime.config);
  const ariaLabel = gt`Runtime: ${{ name: props.runtime.displayName }}, ${{ state: stateLabel }}`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {props.display === "composer" ? (
        <PopoverTrigger
          render={<ComposerControl size="xs" className="min-w-0" data-composer-context-control />}
          aria-label={ariaLabel}
        >
          <RuntimeIcon state={state} className="size-3.5 shrink-0" />
          <span data-composer-control-label className="min-w-0 truncate">
            {props.runtime.displayName}
          </span>
        </PopoverTrigger>
      ) : (
        <PopoverTrigger render={<ThreadDetailsControl part="select" />} aria-label={ariaLabel}>
          <RuntimeIcon state={state} className="size-4 shrink-0" />
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span className="min-w-0 truncate">{props.runtime.displayName}</span>
            <span className="ml-auto flex shrink-0 items-baseline gap-2 ps-2">
              {countsPanel !== undefined && state === "running" ? (
                <PanelCounts
                  projectRef={props.projectRef}
                  runtimeId={props.runtime.runtimeId}
                  threadId={props.threadId}
                  panel={countsPanel}
                />
              ) : null}
              {state === "running" ? null : (
                <span className="font-normal text-muted-foreground">{stateLabel}</span>
              )}
            </span>
          </span>
        </PopoverTrigger>
      )}
      <PopoverPopup align="start" padding="compact">
        <div className="flex max-w-80 min-w-52 flex-col gap-2 px-1">
          {props.runtime.stoppedBy === undefined ? null : (
            <RuntimeStoppedByNote stoppedBy={props.runtime.stoppedBy} />
          )}
          {lifecycle === "retry" && props.runtime.message !== undefined ? (
            <p className="line-clamp-3 text-xs text-destructive">{props.runtime.message}</p>
          ) : null}
          {lifecycle === "start" || lifecycle === "retry" ? (
            <div>
              <Button size="xs" disabled={!controls.canStart} onClick={() => void controls.start()}>
                {lifecycle === "retry" ? <T>Retry</T> : <T>Start runtime</T>}
              </Button>
            </div>
          ) : null}
          {lifecycle === "starting" ? (
            <>
              <RuntimeStartProgress since={props.runtime.since} progress={props.runtime.progress} />
              <div>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!controls.canCancel}
                  onClick={() => void controls.cancel()}
                >
                  <T>Cancel start</T>
                </Button>
              </div>
            </>
          ) : null}
          {lifecycle === "stop" ? (
            <div>
              <Button
                size="xs"
                variant="outline"
                disabled={!controls.canStop}
                onClick={() => {
                  setOpen(false);
                  void controls.stop(props.runtime.displayName);
                }}
              >
                <T>Stop</T>
              </Button>
            </div>
          ) : null}
          <div>
            <Button
              variant="link"
              size="xs"
              onClick={() => {
                setOpen(false);
                useRightPanelStore
                  .getState()
                  .open(scopeThreadRef(props.projectRef.environmentId, props.threadId), "runtime");
              }}
            >
              <T>Open Runtime tab</T>
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

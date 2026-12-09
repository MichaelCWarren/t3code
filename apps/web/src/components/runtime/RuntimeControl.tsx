import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthPreviewOperateScope,
  ProjectRuntimeId,
  type DiscoveredLocalServer,
  type ProjectRuntimePanel,
  type RuntimePanelCounts,
  type RuntimeStoppedBy,
  type ScopedProjectRef,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { GlobeIcon, HourglassIcon, PlayIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { sharesEnvironmentMachine } from "../../browser/browserTargetResolver";
import { useOpenInSystemBrowser } from "../../browser/useOpenInSystemBrowser";
import { m } from "../../i18n/messages";
import { useProjectRuntimeServers } from "../../portDiscoveryState";
import { useRightPanelStore } from "../../rightPanelStore";
import { useEnvironment } from "../../state/environments";
import { canForwardPorts, useForwardLocality } from "../../state/portForwards";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { openDiscoveredPort } from "../preview/openDiscoveredPort";
import { toastManager } from "../ui/toast";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Radio, RadioGroup } from "../ui/radio-group";
import { useProject } from "../../state/entities";
import { runtimePanelEnvironment } from "../../state/runtimePanels";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ComposerControl } from "../chat/ComposerControl";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { useProjectRunIn } from "../settings/useProjectRunIn";
import { RuntimeIcon, runtimeStateLabel } from "./RuntimeIcon";
import { runtimeLifecycleAction, runtimeServerLink } from "./runtimePanel.logic";
import type { ProjectRuntimeView } from "./useProjectRuntime";
import { useRuntimeControls } from "./useRuntimeControls";
import {
  runtimePanelSubscriptionInput,
  useRuntimePanelOnScreen,
} from "./useRuntimePanelSubscription";

const IDLE_COUNTS_ATOM = Atom.make(AsyncResult.initial<RuntimePanelCounts, never>()).pipe(
  Atom.withLabel("runtime-panel-counts:idle"),
);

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
  const { running, queued } = result.value;
  if (running === 0 && queued === 0) return null;
  const label = gt`${{ running }} running, ${{ queued }} queued`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          className="pointer-events-auto flex shrink-0 items-center gap-2 font-mono font-normal text-muted-foreground tabular-nums"
        />
      }
      label={`${props.panel.title}: ${label}`}
    >
      {running > 0 ? (
        <span className="flex items-center gap-0.5">
          <PlayIcon aria-hidden className="size-3" />
          {running}
        </span>
      ) : null}
      {queued > 0 ? (
        <span className="flex items-center gap-0.5">
          <HourglassIcon aria-hidden className="size-3" />
          {queued}
        </span>
      ) : null}
    </SharedTooltipTrigger>
  );
}

function RunInChoices(props: { readonly projectRef: ScopedProjectRef }) {
  const gt = useGT();
  const project = useProject(props.projectRef);
  const runIn = useProjectRunIn({
    environmentId: props.projectRef.environmentId,
    projectId: props.projectRef.projectId,
    workspaceRoot: project?.workspaceRoot ?? null,
    environmentLabel: gt`this environment`,
  });
  return (
    <>
      <RadioGroup
        aria-label={gt`Run in`}
        disabled={!runIn.canEdit}
        value={runIn.value}
        onValueChange={(next) => void runIn.setRunIn(next)}
      >
        {runIn.presentation.options.map((option) => (
          <label key={option.value} className="flex cursor-pointer items-center gap-2 text-xs">
            <Radio value={option.value} />
            <span className="min-w-0 truncate">{option.label}</span>
          </label>
        ))}
      </RadioGroup>
      {runIn.source === "t3.json" ? (
        <span className="text-2xs text-muted-foreground">
          <T>Set by this project's t3.json.</T>
        </span>
      ) : null}
    </>
  );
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

function RuntimeServerLinks(props: {
  readonly projectRef: ScopedProjectRef;
  readonly threadId: ThreadId;
  readonly servers: ReadonlyArray<DiscoveredLocalServer>;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const { environmentId } = props.projectRef;
  const environment = useEnvironment(environmentId);
  const locality = useForwardLocality(
    environment !== null && environment !== undefined && canForwardPorts(environment)
      ? environmentId
      : null,
  );
  const sameMachine = sharesEnvironmentMachine(environmentId, locality);
  const openInBrowser = useOpenInSystemBrowser(environmentId);
  const canPreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  if (props.servers.length === 0) return null;

  const reportFailure = (title: string, error: unknown) =>
    toastManager.add({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? String(error),
    });

  const open = async (server: DiscoveredLocalServer) => {
    props.onNavigate();
    const { target } = runtimeServerLink(server, sameMachine);
    if (target.kind === "external") {
      await openInBrowser(target.href).catch((error: unknown) =>
        reportFailure(gt`Unable to open in browser`, error),
      );
      return;
    }
    const result = await openDiscoveredPort({
      threadRef: scopeThreadRef(environmentId, props.threadId),
      port: server,
      openPreview,
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt`Unable to open preview`, squashAtomCommandFailure(result));
    }
  };

  return (
    <>
      <span className="text-2xs font-medium text-muted-foreground">
        <T>Servers</T>
      </span>
      <ul className="m-0 flex max-h-40 list-none flex-col items-start overflow-y-auto p-0">
        {props.servers.map((server) => (
          <li key={server.port} className="max-w-full">
            <Button
              variant="link"
              size="xs"
              disabled={!sameMachine && !canPreview}
              onClick={() => void open(server)}
            >
              <span className="truncate">{runtimeServerLink(server, sameMachine).label}</span>
            </Button>
          </li>
        ))}
      </ul>
    </>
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
  const onScreen = useRuntimePanelOnScreen(true);
  const servers = useProjectRuntimeServers({
    environmentId: props.projectRef.environmentId,
    projectId: props.projectRef.projectId,
    active: props.display === "composer" ? open : onScreen && state === "running",
  });
  const count = servers.length;
  const serversLabel = gt`${plural(
    { count },
    { one: part`${{ count }} server listening`, other: part`${{ count }} servers listening` },
  )}`;
  const countsPanel = props.runtime.config?.panels?.find((panel) => panel.showInThreadDetails);
  const ariaLabel = gt`Runtime: ${{ name: props.runtime.displayName }}, ${{ state: stateLabel }}. Open Run in`;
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
              {props.display === "details" && servers.length > 0 ? (
                <SharedTooltipTrigger
                  render={
                    <span
                      role="img"
                      aria-label={serversLabel}
                      className="pointer-events-auto flex shrink-0 items-center gap-0.5 font-mono font-normal text-muted-foreground tabular-nums"
                    />
                  }
                  label={serversLabel}
                >
                  <GlobeIcon aria-hidden className="size-3" />
                  {servers.length}
                </SharedTooltipTrigger>
              ) : null}
              {state === "running" ? null : (
                <span className="font-normal text-muted-foreground">{stateLabel}</span>
              )}
            </span>
          </span>
        </PopoverTrigger>
      )}
      <PopoverPopup align="start" padding="compact">
        <div className="flex min-w-52 flex-col gap-2 px-1">
          <span className="text-2xs font-medium text-muted-foreground">
            <T>Run in</T>
          </span>
          <RunInChoices projectRef={props.projectRef} />
          {props.runtime.stoppedBy === undefined ? null : (
            <RuntimeStoppedByNote stoppedBy={props.runtime.stoppedBy} />
          )}
          {lifecycle === "retry" && props.runtime.message !== undefined ? (
            <p className="line-clamp-3 text-xs text-destructive">{props.runtime.message}</p>
          ) : null}
          {lifecycle === "start" || lifecycle === "retry" ? (
            <div>
              <Button
                size="xs"
                disabled={!controls.canStart}
                onClick={() => {
                  // The trigger turns amber and reads "Starting…", so the popup has nothing left to show.
                  setOpen(false);
                  void controls.start();
                }}
              >
                {lifecycle === "retry" ? <T>Retry</T> : <T>Start runtime</T>}
              </Button>
            </div>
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
          <RuntimeServerLinks
            projectRef={props.projectRef}
            threadId={props.threadId}
            servers={servers}
            onNavigate={() => setOpen(false)}
          />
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

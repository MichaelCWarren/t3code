import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ProjectRuntimeId } from "@t3tools/contracts/projectRuntimes";
import type { RuntimePathProblem } from "@t3tools/contracts/projectRuntimeState";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import type { MessageResolver } from "../../i18n/messages";
import { useProject, useServerConfigs } from "../../state/entities";
import { runtimePathProblemFix } from "../settings/ProjectRuntimesSettings.logic";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { McpUnreachableLine } from "./McpUnreachableLine";
import { RuntimeStartProgress, RuntimeStoppedByNote } from "./RuntimeControl";
import { RuntimeIcon, runtimeStateLabel } from "./RuntimeIcon";
import { RuntimePanelSection } from "./RuntimePanelSection";
import { runtimeLifecycleAction } from "./runtimePanel.logic";
import { useProjectRuntime, useThreadProjectRef } from "./useProjectRuntime";
import { useRuntimeControls } from "./useRuntimeControls";

const SECTION_HEADER_CLASS_NAME =
  "text-2xs font-medium tracking-wide text-muted-foreground uppercase";

const PATH_LABELS = {
  project: msg("Project folder"),
  worktrees: msg("Worktrees folder"),
  attachments: msg("Attachments folder"),
  claudeHome: msg("Claude home"),
  codexHome: msg("Codex home"),
  piSessions: msg("Pi sessions folder"),
} as const;

const pathLabel = (label: RuntimePathProblem["label"], resolve: MessageResolver) =>
  resolve(PATH_LABELS[label]);

export default function RuntimePanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId } = props.threadRef;
  const threadProject = useThreadProjectRef(props.threadRef);
  const projectRef = threadProject?.projectRef ?? null;
  const project = useProject(projectRef);
  const runtime = useProjectRuntime(projectRef);
  const controls = useRuntimeControls(projectRef);
  const panelsSupported =
    useServerConfigs().get(environmentId)?.environment.capabilities.runtimePanels === true;
  const checkedAgo = useRelativeTimeState(runtime?.pathCheck?.checkedAt ?? null);
  const [detailsOpen, setDetailsOpen] = useState<boolean | null>(null);

  if (runtime === null || projectRef === null) {
    return (
      <p className="px-4 py-3 text-xs text-muted-foreground">
        <T>This project runs on the host.</T>
      </p>
    );
  }

  const { displayName, config, pathCheck, message } = runtime;
  const lifecycle = runtimeLifecycleAction(runtime);
  const missing = config === undefined;
  const state = missing ? "error" : runtime.state;
  const stateText = runtimeStateLabel(state, messages);
  const sourceText = runtime.source === "auto" ? gt`Auto` : gt`Chosen`;
  const errorMessage = !missing && state === "error" ? message : undefined;
  const detailText = missing
    ? gt`No runtime named ${{ id: runtime.runtimeId }} is configured`
    : errorMessage === undefined && checkedAgo.status === "relative"
      ? gt`paths checked ${{ ago: checkedAgo.label }}`
      : null;
  const statusLine =
    detailText === null
      ? gt`${{ state: stateText }} · ${{ source: sourceText }}`
      : gt`${{ state: stateText }} · ${{ source: sourceText }} · ${{ detail: detailText }}`;

  const problems = pathCheck?.problems ?? [];
  const detailsExpanded = detailsOpen ?? (state === "error" || problems.length > 0);
  const checked = pathCheck?.checkedCount;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto text-xs">
      <div className="flex items-start gap-2 px-4 pt-3 pb-2">
        <RuntimeIcon state={state} className="mt-0.5 size-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm text-foreground">{displayName}</div>
          <div className="line-clamp-3 text-muted-foreground">{statusLine}</div>
          {runtime.stoppedBy === undefined ? null : (
            <RuntimeStoppedByNote stoppedBy={runtime.stoppedBy} />
          )}
          {lifecycle === "starting" ? (
            <RuntimeStartProgress since={runtime.since} progress={runtime.progress} />
          ) : null}
          {errorMessage === undefined ? null : (
            <p className="mt-1 max-h-48 overflow-y-auto font-mono text-2xs break-words whitespace-pre-wrap text-destructive">
              {errorMessage}
            </p>
          )}
        </div>
        {lifecycle === "stop" ? (
          <Button
            variant="outline"
            size="xs"
            disabled={!controls.canStop}
            onClick={() => void controls.stop(displayName)}
          >
            {controls.pending === "stop" ? <Spinner /> : null}
            <T>Stop</T>
          </Button>
        ) : lifecycle === "starting" ? (
          <Button
            variant="outline"
            size="xs"
            disabled={!controls.canCancel}
            onClick={() => void controls.cancel()}
          >
            {controls.pending === "cancel" ? <Spinner /> : null}
            <T>Cancel</T>
          </Button>
        ) : lifecycle === "start" || lifecycle === "retry" ? (
          <Button
            variant="outline"
            size="xs"
            disabled={!controls.canStart}
            onClick={() => void controls.start()}
          >
            {controls.pending === "start" ? <Spinner /> : null}
            {lifecycle === "retry" ? gt`Retry` : gt`Start`}
          </Button>
        ) : null}
      </div>

      {config?.panels === undefined || config.panels.length === 0 ? null : panelsSupported ? (
        config.panels.map((panel) => (
          <RuntimePanelSection
            key={panel.id}
            environmentId={environmentId}
            projectId={projectRef.projectId}
            runtimeId={ProjectRuntimeId.make(runtime.runtimeId)}
            threadId={props.threadRef.threadId}
            panel={panel}
            visible={props.visible}
            workspaceRoot={project?.workspaceRoot}
            worktreePath={threadProject?.worktreePath ?? null}
            pathMap={config.pathMap}
          />
        ))
      ) : (
        <p className="px-4 py-2 text-muted-foreground">
          <T>Update this environment's T3 Code server to show panels.</T>
        </p>
      )}

      <section className="flex flex-col gap-1 px-4 pt-2 pb-3" aria-label={gt`Path check`}>
        <h3 className={SECTION_HEADER_CLASS_NAME}>
          <T>Path check</T>
        </h3>
        {pathCheck === undefined ? (
          <p className="text-muted-foreground">
            <T>Not checked yet</T>
          </p>
        ) : (
          <>
            <p className="text-muted-foreground">
              {checked === undefined
                ? (pathCheck.message ?? pathCheck.status)
                : gt`${{ shared: checked - problems.length }} of ${{ total: checked }} shared`}
              {problems.length === 0 ? null : (
                <>
                  {" · "}
                  <button
                    type="button"
                    className="cursor-pointer underline-offset-2 hover:underline"
                    aria-expanded={detailsExpanded}
                    onClick={() => setDetailsOpen(!detailsExpanded)}
                  >
                    <T>details</T>
                  </button>
                </>
              )}
            </p>
            {detailsExpanded && problems.length > 0 ? (
              <ul className="flex flex-col gap-1.5">
                {problems.map((problem) => (
                  <li key={`${problem.label}:${problem.hostPath}`} className="min-w-0">
                    <div className="flex min-w-0 items-baseline gap-1.5">
                      <span aria-label={gt`Not shared`} role="img" className="text-destructive">
                        ✕
                      </span>
                      <span>{pathLabel(problem.label, messages)}</span>
                    </div>
                    <div className="truncate font-mono text-2xs text-muted-foreground">
                      {problem.hostPath === problem.runtimePath
                        ? problem.hostPath
                        : `${problem.hostPath} → ${problem.runtimePath}`}
                    </div>
                    <div className="text-destructive/80">
                      {runtimePathProblemFix(problem.problem, messages)}
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}
            {problems.length > 0 && pathCheck.mcpUnreachable !== undefined ? (
              <McpUnreachableLine url={pathCheck.mcpUnreachable.url} />
            ) : null}
            {problems.length === 0 && pathCheck.message !== undefined ? (
              <p className="text-muted-foreground">{pathCheck.message}</p>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}

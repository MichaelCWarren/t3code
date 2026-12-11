import { useAtomValue } from "@effect/atom-react";
import {
  ProjectRuntimeId,
  type RuntimePanelCounts,
  type ScopedProjectRef,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { HourglassIcon, PlayIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { runtimePanelEnvironment } from "../../state/runtimePanels";
import { environmentRuntimeStatesAtom } from "../../state/runtimeStates";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarVisibility } from "../ui/sidebar";
import { panelUsesThreadId, queueCountsPanel, threadQueueCount } from "./runtimePanel.logic";
import {
  runtimePanelSubscriptionInput,
  useRuntimePanelOnScreen,
} from "./useRuntimePanelSubscription";

export const IDLE_COUNTS_ATOM = Atom.make(AsyncResult.initial<RuntimePanelCounts, never>()).pipe(
  Atom.withLabel("runtime-panel-counts:idle"),
);

/** Not interactive: the sidebar draws it inside rows that are buttons. */
export function QueueCounts(props: {
  readonly running: number;
  readonly queued: number;
  readonly panelTitle: string;
  readonly className?: string;
}) {
  const gt = useGT();
  const { running, queued } = props;
  if (running === 0 && queued === 0) return null;
  const label = gt`${{ running }} running, ${{ queued }} queued`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          className={cn(
            "pointer-events-auto flex shrink-0 items-center gap-2 font-mono font-normal text-muted-foreground tabular-nums",
            props.className,
          )}
        />
      }
      label={`${props.panelTitle}: ${label}`}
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

interface SidebarQueueCountsQuery {
  readonly projectRefs: ReadonlyArray<ScopedProjectRef>;
  readonly threadRef?: ScopedThreadRef;
}

const NO_COUNTS_ATOM = Atom.make(null).pipe(Atom.withLabel("sidebar-queue-counts:off"));

/** The sidebar never shows a thread's side chats or subagents, so their builds count on it. */
function threadAndHiddenChildren(get: Atom.AtomContext, ref: ScopedThreadRef) {
  return [
    ref.threadId,
    ...get(environmentThreadShells.sideChatsAtom(ref)).map((thread) => thread.id),
    ...get(environmentThreadShells.descendantSubagentsAtom(ref)).map((thread) => thread.id),
  ];
}

const sidebarQueueCountsAtom = Atom.family((key: string) => {
  const query: SidebarQueueCountsQuery = JSON.parse(key);
  return Atom.make((get) => {
    let running = 0;
    let queued = 0;
    let panelTitle: string | undefined;
    for (const { environmentId, projectId } of query.projectRefs) {
      const state = get(environmentRuntimeStatesAtom)
        .get(environmentId)
        ?.find((entry) => entry.projectId === projectId);
      if (state?.state !== "running") continue;
      const runtimeId = ProjectRuntimeId.make(state.runtimeId);
      const runtimes = get(serverEnvironment.settingsValueAtom(environmentId))?.runtimes;
      const panel = queueCountsPanel(runtimes?.[runtimeId]);
      // A panel that runs per thread would need a poll for every row, so the sidebar skips it.
      if (panel === undefined || panelUsesThreadId(panel)) continue;
      panelTitle ??= panel.title;
      const result = get(
        runtimePanelEnvironment.panelCounts({
          environmentId,
          input: runtimePanelSubscriptionInput({
            projectId,
            runtimeId,
            panel,
          }),
        }),
      );
      // A failed refresh keeps the last good counts; thread details flags it, the sidebar hides them.
      if (!AsyncResult.isSuccess(result) || result.value.error) continue;
      const threadIds =
        query.threadRef === undefined
          ? (get(environmentThreadShells.environmentThreadRefsByProjectAtom(environmentId))
              .get(projectId)
              ?.map((ref) => ref.threadId) ?? [])
          : threadAndHiddenChildren(get, query.threadRef);
      running += threadQueueCount(result.value, threadIds, "running");
      queued += threadQueueCount(result.value, threadIds, "queued");
    }
    return panelTitle === undefined ? null : { running, queued, panelTitle };
  }).pipe(Atom.withLabel(`sidebar-queue-counts:${key}`));
});

/**
 * Running and queued rows of each project's thread-details counts panel, for one thread or for
 * every thread in the projects. A panel can list other projects' jobs, so only rows that name one
 * of these threads count. Null when nothing runs or waits.
 */
export function useRuntimeQueueCounts(props: {
  readonly projectRefs: ReadonlyArray<ScopedProjectRef>;
  readonly threadRef?: ScopedThreadRef;
}) {
  const onScreen = useRuntimePanelOnScreen(useSidebarVisibility());
  const query: SidebarQueueCountsQuery = {
    projectRefs: props.projectRefs.map(({ environmentId, projectId }) => ({
      environmentId,
      projectId,
    })),
    ...(props.threadRef === undefined
      ? {}
      : {
          threadRef: {
            environmentId: props.threadRef.environmentId,
            threadId: props.threadRef.threadId,
          },
        }),
  };
  const counts = useAtomValue(
    onScreen ? sidebarQueueCountsAtom(JSON.stringify(query)) : NO_COUNTS_ATOM,
  );
  return counts === null || (counts.running === 0 && counts.queued === 0) ? null : counts;
}

export function RuntimeQueueCounts(props: {
  readonly projectRefs: ReadonlyArray<ScopedProjectRef>;
  readonly threadRef?: ScopedThreadRef;
  readonly className?: string;
}) {
  const counts = useRuntimeQueueCounts(props);
  if (counts === null) return null;
  return (
    <QueueCounts
      running={counts.running}
      queued={counts.queued}
      panelTitle={counts.panelTitle}
      {...(props.className === undefined ? {} : { className: props.className })}
    />
  );
}

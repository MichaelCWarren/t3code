import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { RuntimePanelCounts } from "@t3tools/contracts/projectRuntimePanels";
import { ProjectRuntimeId, RUN_IN_HOST } from "@t3tools/contracts/projectRuntimes";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { HourglassIcon, PlayIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { useQuietThreadShell } from "../../state/entities";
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

interface QueueCountsQuery {
  readonly projectRefs: ReadonlyArray<ScopedProjectRef>;
  readonly threadRef?: ScopedThreadRef;
  /** Leaves out the thread's side chats and subagents, for a list that gives each its own row. */
  readonly ownJobsOnly?: boolean;
}

const NO_COUNTS_ATOM = Atom.make(null).pipe(Atom.withLabel("runtime-queue-counts:off"));

const threadAndChildIdsAtom = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get) => [
    ref.threadId,
    ...get(environmentThreadShells.sideChatsAtom(ref)).map((thread) => thread.id),
    ...get(environmentThreadShells.descendantSubagentsAtom(ref)).map((thread) => thread.id),
  ]).pipe(Atom.withLabel(`thread-and-child-ids:${key}`));
});

/** A thread's jobs include those of its side chats and subagents, here and in the sidebar. */
export function useThreadAndChildIds(ref: ScopedThreadRef) {
  return useAtomValue(threadAndChildIdsAtom(threadKey(ref)));
}

const queueCountsAtom = Atom.family((key: string) => {
  const query: QueueCountsQuery = JSON.parse(key);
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
      // A panel that runs per thread would need a poll for every row, so rows skip it.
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
      // A failed refresh keeps the last good counts; thread details flags it, rows hide them.
      if (!AsyncResult.isSuccess(result) || result.value.error) continue;
      const threadIds =
        query.threadRef === undefined
          ? (get(environmentThreadShells.environmentThreadRefsByProjectAtom(environmentId))
              .get(projectId)
              ?.map((ref) => ref.threadId) ?? [])
          : query.ownJobsOnly
            ? [query.threadRef.threadId]
            : get(threadAndChildIdsAtom(threadKey(query.threadRef)));
      running += threadQueueCount(result.value, threadIds, "running");
      queued += threadQueueCount(result.value, threadIds, "queued");
    }
    return panelTitle === undefined ? null : { running, queued, panelTitle };
  }).pipe(Atom.withLabel(`runtime-queue-counts:${key}`));
});

function useQueueCounts(props: QueueCountsQuery, visible: boolean) {
  const onScreen = useRuntimePanelOnScreen(visible);
  const query: QueueCountsQuery = {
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
    ...(props.ownJobsOnly ? { ownJobsOnly: true } : {}),
  };
  const counts = useAtomValue(onScreen ? queueCountsAtom(JSON.stringify(query)) : NO_COUNTS_ATOM);
  return counts === null || (counts.running === 0 && counts.queued === 0) ? null : counts;
}

/**
 * Running and queued rows of each project's thread-details counts panel, for one thread or for
 * every thread in the projects. A panel can list other projects' jobs, so only rows that name one
 * of these threads count. Null when nothing runs or waits.
 */
export function useRuntimeQueueCounts(props: {
  readonly projectRefs: ReadonlyArray<ScopedProjectRef>;
  readonly threadRef?: ScopedThreadRef;
}) {
  return useQueueCounts(props, useSidebarVisibility());
}

/**
 * The jobs of one subagent or side chat, on its row in its parent's lists. Reads the parent's
 * panel, so the rows add up to the parent's count.
 */
export function ChildThreadQueueCounts(props: {
  readonly parentRef: ScopedThreadRef;
  readonly childThreadId: ThreadId;
  readonly ownJobsOnly?: boolean;
  readonly visible?: boolean;
}) {
  const { environmentId } = props.parentRef;
  const parent = useQuietThreadShell(props.parentRef);
  const counts = useQueueCounts(
    {
      projectRefs:
        parent === null || parent.runIn === RUN_IN_HOST
          ? []
          : [scopeProjectRef(environmentId, parent.projectId)],
      threadRef: scopeThreadRef(environmentId, props.childThreadId),
      ownJobsOnly: props.ownJobsOnly === true,
    },
    props.visible ?? true,
  );
  return counts === null ? null : <QueueCounts {...counts} className="text-2xs" />;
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

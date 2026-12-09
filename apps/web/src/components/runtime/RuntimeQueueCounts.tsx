import { useAtomValue } from "@effect/atom-react";
import {
  ProjectRuntimeId,
  type RuntimePanelCounts,
  type ScopedProjectRef,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { HourglassIcon, PlayIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { runtimePanelEnvironment } from "../../state/runtimePanels";
import { environmentThreadShells } from "../../state/threads";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { panelUsesThreadId, threadQueueCount } from "./runtimePanel.logic";
import { useProjectRuntime } from "./useProjectRuntime";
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

const NO_THREAD_IDS: ReadonlyArray<string> = [];

/**
 * The thread-details counts panel's running and queued rows for one thread, or without `threadId`
 * for every thread in the project. A panel can list other projects' jobs, so only rows that name
 * one of these threads count.
 */
export function RuntimeQueueCounts(props: {
  readonly projectRef: ScopedProjectRef;
  readonly threadId?: ThreadId;
  readonly className?: string;
}) {
  const { environmentId, projectId } = props.projectRef;
  const runtime = useProjectRuntime(props.projectRef);
  const onScreen = useRuntimePanelOnScreen(true);
  const projectThreadRefs = useAtomValue(
    environmentThreadShells.environmentThreadRefsByProjectAtom(environmentId),
    (refsByProject) => (props.threadId === undefined ? refsByProject.get(projectId) : undefined),
  );
  // A panel that runs per thread would need a poll for every row, so the sidebar skips it.
  const panel = runtime?.config?.panels?.find(
    (candidate) => candidate.showInThreadDetails === true && !panelUsesThreadId(candidate),
  );
  const active = onScreen && runtime?.state === "running" && panel !== undefined;
  const threadIds =
    props.threadId === undefined
      ? (projectThreadRefs?.map((ref) => ref.threadId) ?? NO_THREAD_IDS)
      : [props.threadId];
  const atom =
    active && runtime !== null
      ? runtimePanelEnvironment.panelCounts({
          environmentId,
          input: runtimePanelSubscriptionInput({
            projectId,
            runtimeId: ProjectRuntimeId.make(runtime.runtimeId),
            panel,
          }),
        })
      : IDLE_COUNTS_ATOM;
  // A failed refresh keeps the last good counts; thread details flags it, the sidebar just hides them.
  const countOf =
    (state: "running" | "queued") =>
    (result: AsyncResult.AsyncResult<RuntimePanelCounts, unknown>) =>
      AsyncResult.isSuccess(result) && !result.value.error
        ? threadQueueCount(result.value, threadIds, state)
        : 0;
  const running = useAtomValue(atom, countOf("running"));
  const queued = useAtomValue(atom, countOf("queued"));
  if (panel === undefined) return null;
  return (
    <QueueCounts
      running={running}
      queued={queued}
      panelTitle={panel.title}
      {...(props.className === undefined ? {} : { className: props.className })}
    />
  );
}

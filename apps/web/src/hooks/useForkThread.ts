import { useMessages, msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ForkThreadFromRunInput } from "@t3tools/client-runtime/operations";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useRouter } from "@tanstack/react-router";
import { newThreadId } from "~/lib/utils";
import { waitForThreadShell } from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";

interface ForkThreadInput extends Pick<
  ForkThreadFromRunInput,
  "sourceThreadId" | "runId" | "runIn"
> {
  readonly environmentId: EnvironmentId;
  readonly sourceTitle: string;
  readonly failureMessage: string;
}

/** Forks a thread and opens the fork. Resolves to an error message to show, or null. */
export function useForkThread() {
  const m = useMessages();
  const router = useRouter();
  const forkThreadFromRun = useAtomCommand(threadEnvironment.forkFromRun, {
    reportFailure: false,
  });

  return async (input: ForkThreadInput): Promise<string | null> => {
    const sourcePathname = (router.state.resolvedLocation ?? router.state.location).pathname;
    const targetThreadRef = scopeThreadRef(input.environmentId, newThreadId());
    const result = await forkThreadFromRun({
      environmentId: input.environmentId,
      input: {
        sourceThreadId: input.sourceThreadId,
        targetThreadId: targetThreadRef.threadId,
        title: m(msg`${{ title: input.sourceTitle }} fork`),
        ...(input.runId === undefined ? {} : { runId: input.runId }),
        ...(input.runIn === undefined ? {} : { runIn: input.runIn }),
      },
    });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return null;
      return thrownErrorMessage(squashAtomCommandFailure(result), m) ?? input.failureMessage;
    }
    if (!(await waitForThreadShell(targetThreadRef))) {
      return m(
        msg(
          "The fork was created, but its thread data did not reach this client. Reconnect and try opening it from the sidebar.",
        ),
      );
    }
    // The source is the chat on screen; latestLocation also holds a pending navigation away from it.
    if (router.latestLocation.pathname !== sourcePathname) return null;
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(targetThreadRef),
    });
    return null;
  };
}

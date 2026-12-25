import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RuntimePanelSubscriptionInput } from "@t3tools/contracts/projectRuntimePanels";
import type { ProjectRuntimeId, ProjectRuntimePanel } from "@t3tools/contracts/projectRuntimes";
import { use, useSyncExternalStore } from "react";

import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { panelUsesThreadId } from "./runtimePanel.logic";

const readDocumentVisible = () => getDocumentActivity().visible;
const readServerDocumentVisible = () => true;

/** The server runs a panel's command only while someone listens, so listen only when it shows. */
export function useRuntimePanelOnScreen(visible: boolean): boolean {
  const hiddenThread = use(HiddenThreadContext);
  const documentVisible = useSyncExternalStore(
    subscribeDocumentActivity,
    readDocumentVisible,
    readServerDocumentVisible,
  );
  return visible && !hiddenThread && documentVisible;
}

export function runtimePanelSubscriptionInput(input: {
  readonly projectId: ProjectId;
  readonly runtimeId: ProjectRuntimeId;
  readonly threadId?: ThreadId;
  readonly panel: ProjectRuntimePanel;
}): RuntimePanelSubscriptionInput {
  return {
    projectId: input.projectId,
    runtimeId: input.runtimeId,
    panelId: input.panel.id,
    ...(panelUsesThreadId(input.panel) && input.threadId !== undefined
      ? { threadId: input.threadId }
      : {}),
  };
}

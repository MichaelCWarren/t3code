import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { BoxIcon, PlayIcon, SquareIcon, XIcon } from "lucide-react";

import { useRightPanelStore } from "../../rightPanelStore";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../CommandPalette.logic";
import { runtimeLifecycleAction } from "./runtimePanel.logic";
import { useProjectRuntime, useThreadProjectRef } from "./useProjectRuntime";
import { useRuntimeControls } from "./useRuntimeControls";

/** Empty unless the active thread's project runs in a runtime. */
export function useRuntimePaletteItems(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<CommandPaletteActionItem> {
  const gt = useGT();
  const projectRef = useThreadProjectRef(threadRef)?.projectRef ?? null;
  const runtime = useProjectRuntime(projectRef);
  const controls = useRuntimeControls(projectRef);
  if (runtime === null || threadRef === null) return [];

  const items: CommandPaletteActionItem[] = [
    {
      kind: "action",
      value: "action:open-runtime-tab",
      searchTerms: ["runtime", "container", "panels", "path check"],
      title: gt`Show runtime`,
      icon: <BoxIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        useRightPanelStore.getState().open(threadRef, "runtime");
      },
    },
  ];
  const lifecycle = runtimeLifecycleAction(runtime);
  if (lifecycle === "start" || lifecycle === "retry") {
    items.push({
      kind: "action",
      value: "action:start-runtime",
      searchTerms: ["runtime", "start", "container", "retry"],
      title: gt`Start runtime`,
      disabled: !controls.canStart,
      icon: <PlayIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await controls.start();
      },
    });
  }
  if (lifecycle === "starting") {
    items.push({
      kind: "action",
      value: "action:cancel-runtime-start",
      searchTerms: ["runtime", "cancel", "stop", "container"],
      title: gt`Cancel runtime start`,
      disabled: !controls.canCancel,
      icon: <XIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await controls.cancel();
      },
    });
  }
  if (lifecycle === "stop") {
    items.push({
      kind: "action",
      value: "action:stop-runtime",
      searchTerms: ["runtime", "stop", "container"],
      title: gt`Stop runtime`,
      disabled: !controls.canStop,
      icon: <SquareIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await controls.stop(runtime.displayName);
      },
    });
  }
  return items;
}

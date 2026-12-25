import type { RuntimeRunState } from "@t3tools/contracts/projectRuntimeState";
import { Box } from "lucide-react";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";

const STATE_TINT: Record<RuntimeRunState, string> = {
  running: "text-success",
  stopped: "text-muted-foreground",
  starting: "text-warning",
  error: "text-destructive",
};

/** The glyph's stroke color is the state: no dot, no pill, no animation. */
export function RuntimeIcon(props: {
  readonly state: RuntimeRunState;
  readonly className?: string;
}) {
  return <Box aria-hidden className={cn(STATE_TINT[props.state], props.className)} />;
}

export function runtimeStateLabel(
  state: RuntimeRunState,
  resolve: MessageResolver = mSource,
): string {
  switch (state) {
    case "running":
      return resolve(msg("Running"));
    case "stopped":
      return resolve(msg("Stopped"));
    case "starting":
      return resolve(msg("Starting…"));
    case "error":
      return resolve(msg("Error"));
  }
}

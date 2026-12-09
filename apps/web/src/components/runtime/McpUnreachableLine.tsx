import { useGT } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";

export function McpUnreachableLine(props: { readonly url: string }) {
  const gt = useGT();
  return (
    <p className="flex items-start gap-1.5 text-warning-foreground">
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-current" />
      <span>
        {gt`Agents in this runtime can't reach T3 Code at ${{ url: props.url }}, so they run without T3 Code's tools. Check the runtime's host address.`}
      </span>
    </p>
  );
}

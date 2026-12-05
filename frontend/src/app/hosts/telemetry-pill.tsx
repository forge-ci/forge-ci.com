// A status pill with an icon and a label, so a state is never shown by color alone.
import type { ReactElement } from "react";

import { cn } from "../cn";
import { PILL_BASE } from "../ui/dashboard";
import type { PillTone, PillView } from "./telemetry-model";

const ICON: Record<PillTone, string> = {
  ok: "text-good",
  active: "text-series-1",
  warn: "text-warning",
  error: "text-series-3",
  muted: "text-ink-muted",
};

export function TelemetryPill(props: {
  readonly pill: PillView;
  /** Hover text with the details behind the state. */
  readonly title?: string | undefined;
}): ReactElement {
  const { pill } = props;
  return (
    <span
      className={cn(PILL_BASE, pill.tone === "error" ? "border-series-3" : "border-line")}
      data-pill={pill.tone}
      title={props.title}
    >
      <span className={ICON[pill.tone]}>{pill.icon}</span>
      <span>{pill.label}</span>
    </span>
  );
}

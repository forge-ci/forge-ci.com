// A status pill with an icon and a label, so a state is never shown by color alone.
import type { ReactElement } from "react";

import type { PillView } from "./telemetry-model";

export function TelemetryPill(props: {
  readonly pill: PillView;
  /** Hover text with the details behind the state. */
  readonly title?: string | undefined;
}): ReactElement {
  const { pill } = props;
  return (
    <span className={`status telemetry-pill telemetry-pill-${pill.tone}`} title={props.title}>
      <span className="status-icon">{pill.icon}</span>
      <span>{pill.label}</span>
    </span>
  );
}

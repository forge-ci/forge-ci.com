// A status pill with an icon and a label, so a state is never shown by color alone.
import type { ReactElement } from "react";

import type { PillView } from "./telemetry-model";

export function TelemetryPill({ pill }: { readonly pill: PillView }): ReactElement {
  return (
    <span className={`status telemetry-pill telemetry-pill-${pill.tone}`}>
      <span className="status-icon">{pill.icon}</span>
      <span>{pill.label}</span>
    </span>
  );
}

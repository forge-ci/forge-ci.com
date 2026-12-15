// Compact Power policy telemetry section on a host card.
import type { ReactElement } from "react";

import { watts } from "../../format";
import type { HostPowerStatus } from "../../host-telemetry";
import { formatRelativeAge } from "../../time";
import { powerDriftPill, powerPolicyMeta } from "./telemetry-model";
import { TelemetryPill } from "./telemetry-pill";
import { AGE, HEAD, NOTE, SECTION, TITLE, TITLE_GROUP } from "./telemetry-ui";

export function PowerPolicySection(props: {
  readonly power: HostPowerStatus;
  readonly now: number;
}): ReactElement {
  const { power, now } = props;
  const items = powerPolicyMeta(power);
  const sockets =
    power.socket_watts.length > 0
      ? `Sockets: ${power.socket_watts.map((w, i) => `S${String(i)} ${watts(w)}`).join(" · ")}`
      : null;

  return (
    <section className={SECTION} data-telemetry="power-policy">
      <div className={HEAD}>
        <div className={TITLE_GROUP}>
          <h3 className={TITLE}>Power policy</h3>
          <span className={AGE}>{formatRelativeAge(now - power.observed_at)}</span>
        </div>
        <TelemetryPill
          pill={powerDriftPill(power)}
          title={
            power.policy_drift
              ? "Observed hardware caps differ from the configured fleet power policy."
              : "Hardware RAPL and chassis caps match the configured fleet power policy."
          }
        />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] tabular-nums">
        {items.map((item) => (
          <span key={item.label} className="inline-flex items-baseline gap-[5px]">
            <span className="text-ink-muted">{item.label}</span>
            <span className="font-medium text-ink">{item.value}</span>
          </span>
        ))}
      </div>
      {sockets !== null && <p className={NOTE}>{sockets}</p>}
    </section>
  );
}

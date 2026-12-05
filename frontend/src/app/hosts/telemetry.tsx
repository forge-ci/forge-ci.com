// Deploy mode views, and the telemetry sections of a host card in order.
import type { ReactElement } from "react";

import type { DeployModeStatus, HostTelemetrySnapshot } from "../../host-telemetry";
import { formatRelativeAge } from "../../time";
import { cn } from "../cn";
import { BtrfsLayersSection } from "./btrfs-layers";
import { DiskJanitorSection } from "./disk-janitor";
import { deployMeta, deployPill } from "./telemetry-model";
import { TelemetryPill } from "./telemetry-pill";

/** Renders nothing when there are no facts to show. */
function DeployMeta({ status }: { readonly status: DeployModeStatus }): ReactElement | null {
  const items = deployMeta(status);
  if (items.length === 0) return null;
  return (
    <div className="telemetry-meta-row">
      {items.map((item) =>
        item.kind === "tag" ? (
          <span key={item.label} className={cn("telemetry-tag", item.warn && "telemetry-tag-warn")}>
            {item.label}
          </span>
        ) : (
          <span key={item.label} className="telemetry-meta-item">
            <span className="telemetry-meta-label">{item.label}</span>
            {item.kind === "code" ? (
              <code>{item.value}</code>
            ) : (
              <span className="telemetry-meta-val">{item.value}</span>
            )}
          </span>
        ),
      )}
    </div>
  );
}

/** Host card section for the autonomous deploy mode. */
export function DeployModeSection(props: {
  readonly status: DeployModeStatus;
  readonly now: number;
}): ReactElement {
  const { status, now } = props;
  return (
    <section className="host-telemetry host-telemetry-deploy" data-telemetry="deploy-mode">
      <div className="host-telemetry-head">
        <div className="host-telemetry-title-group">
          <h3 className="host-telemetry-title">Deploy mode</h3>
          <span className="host-telemetry-age">{formatRelativeAge(now - status.updated_at)}</span>
        </div>
        <TelemetryPill pill={deployPill(status)} />
      </div>
      <DeployMeta status={status} />
      {status.reason !== null && <p className="telemetry-note">{status.reason}</p>}
      {status.last_error !== null && (
        <p className="telemetry-alert telemetry-alert-error">{status.last_error}</p>
      )}
    </section>
  );
}

/** Compact deploy mode block for a Git Ops Fleet table cell. */
export function DeployModeInline({ status }: { readonly status: DeployModeStatus }): ReactElement {
  return (
    <div className="fleet-deploy-mode" data-telemetry="fleet-deploy-mode">
      <div className="fleet-deploy-mode-head">
        <TelemetryPill pill={deployPill(status, "Deploy mode")} />
      </div>
      <DeployMeta status={status} />
      {status.reason !== null && (
        <div className="telemetry-note">{`Reason · ${status.reason}`}</div>
      )}
      {status.last_error !== null && (
        <div className="telemetry-alert telemetry-alert-error">{`Error · ${status.last_error}`}</div>
      )}
    </div>
  );
}

/** Every telemetry section a host reports: deploy mode, Btrfs layers, disk janitor. */
export function HostTelemetry(props: {
  readonly telemetry: HostTelemetrySnapshot;
  readonly now: number;
}): ReactElement {
  const { telemetry, now } = props;
  return (
    <>
      {telemetry.deploy_mode !== undefined && (
        <DeployModeSection status={telemetry.deploy_mode} now={now} />
      )}
      {telemetry.btrfs_layers !== undefined && (
        <BtrfsLayersSection accounting={telemetry.btrfs_layers} now={now} />
      )}
      {telemetry.disk_janitor !== undefined && (
        <DiskJanitorSection janitor={telemetry.disk_janitor} now={now} />
      )}
    </>
  );
}

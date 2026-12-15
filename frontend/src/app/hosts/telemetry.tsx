// Deploy mode views, and the telemetry sections of a host card in order.
import type { ReactElement } from "react";

import type { DeployModeStatus, HostTelemetrySnapshot } from "../../host-telemetry";
import { formatRelativeAge } from "../../time";
import { BtrfsLayersSection } from "./btrfs-layers";
import { DiskJanitorSection } from "./disk-janitor";
import { DispatcherTelemetrySection } from "./dispatcher-telemetry";
import { PowerPolicySection } from "./power-policy";
import { deployMeta, deployPill } from "./telemetry-model";
import { CODE } from "../ui/dashboard";
import { TelemetryPill } from "./telemetry-pill";
import { AGE, alertClass, HEAD, NOTE, SECTION, Tag, TITLE, TITLE_GROUP } from "./telemetry-ui";

/** Renders nothing when there are no facts to show. */
function DeployMeta({ status }: { readonly status: DeployModeStatus }): ReactElement | null {
  const items = deployMeta(status);
  if (items.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] tabular-nums">
      {items.map((item) =>
        item.kind === "tag" ? (
          <Tag key={item.label} warn={item.warn}>
            {item.label}
          </Tag>
        ) : (
          <span key={item.label} className="inline-flex items-baseline gap-[5px]">
            <span className="text-ink-muted">{item.label}</span>
            {item.kind === "code" ? (
              <code
                className={`${CODE} rounded border border-line bg-page px-1 py-px text-[11.5px] text-ink`}
              >
                {item.value}
              </code>
            ) : (
              <span className="font-medium text-ink">{item.value}</span>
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
    <section className={SECTION} data-telemetry="deploy-mode">
      <div className={HEAD}>
        <div className={TITLE_GROUP}>
          <h3 className={TITLE}>Deploy mode</h3>
          <span className={AGE}>{formatRelativeAge(now - status.updated_at)}</span>
        </div>
        <TelemetryPill pill={deployPill(status)} />
      </div>
      <DeployMeta status={status} />
      {status.reason !== null && <p className={NOTE}>{status.reason}</p>}
      {status.last_error !== null && (
        <p className={alertClass("error")} data-alert="error">
          {status.last_error}
        </p>
      )}
    </section>
  );
}

/** Compact deploy mode block for a Git Ops Fleet table cell. */
export function DeployModeInline({ status }: { readonly status: DeployModeStatus }): ReactElement {
  return (
    <div
      className="mt-1.5 border-t border-line pt-1.5 first:mt-0 first:border-t-0 first:pt-0"
      data-telemetry="fleet-deploy-mode"
    >
      <div className="flex items-center gap-1.5">
        <TelemetryPill pill={deployPill(status, "Deploy mode")} />
      </div>
      <DeployMeta status={status} />
      {status.reason !== null && <div className={NOTE}>{`Reason · ${status.reason}`}</div>}
      {status.last_error !== null && (
        <div
          className={alertClass("error")}
          data-alert="error"
        >{`Error · ${status.last_error}`}</div>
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
      {telemetry.dispatcher_telemetry !== undefined && (
        <DispatcherTelemetrySection telemetry={telemetry.dispatcher_telemetry} now={now} />
      )}
      {telemetry.power !== undefined && <PowerPolicySection power={telemetry.power} now={now} />}
    </>
  );
}

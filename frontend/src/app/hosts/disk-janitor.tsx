// Host card section: disk janitor state, reclaimed space and watched mounts.
import type { ReactElement } from "react";

import { binaryBytes } from "../../format";
import type { DiskJanitorState, DiskJanitorStatus } from "../../host-telemetry";
import { formatRelativeAge } from "../../time";
import { janitorPill, reclaimBreakdown, usageText } from "./telemetry-model";
import { TelemetryPill } from "./telemetry-pill";

function MountRow(props: {
  readonly path: string;
  readonly meta: string;
  readonly usage: string;
  readonly state: DiskJanitorState;
  readonly error?: string | null;
}): ReactElement {
  return (
    <li className="janitor-mount-row">
      <div className="janitor-mount-info">
        <code className="janitor-mount-path">{props.path}</code>
        <span className="janitor-mount-meta">{props.meta}</span>
      </div>
      <div className="janitor-mount-right">
        {props.usage !== "" && <span className="janitor-mount-usage">{props.usage}</span>}
        <TelemetryPill pill={janitorPill(props.state)} />
      </div>
      {props.error !== null && props.error !== undefined && (
        <div className="telemetry-alert telemetry-alert-error janitor-mount-error">
          {props.error}
        </div>
      )}
    </li>
  );
}

function Mounts({ janitor }: { readonly janitor: DiskJanitorStatus }): ReactElement | null {
  const squota = janitor.gates_squota;
  if (janitor.mounts.length === 0 && squota === null) return null;
  return (
    <ul className="janitor-mounts">
      {janitor.mounts.map((mount) => (
        <MountRow
          key={mount.path}
          path={mount.path}
          meta={`${mount.tier} · ${mount.fs_type}`}
          usage={usageText({ ...mount, unallocated_pct: mount.btrfs_unallocated_pct })}
          state={mount.state}
          error={mount.error}
        />
      ))}
      {squota !== null && (
        <MountRow
          path={squota.path}
          meta={squota.source === null ? "gates squota" : `gates · ${squota.source}`}
          usage={usageText({ ...squota, total_gib: squota.limit_gib })}
          state={squota.state}
        />
      )}
    </ul>
  );
}

function Summary({ janitor }: { readonly janitor: DiskJanitorStatus }): ReactElement {
  const breakdown = reclaimBreakdown(janitor.last_reclaim_bytes);
  return (
    <dl className="telemetry-kv">
      <div title={breakdown}>
        <dt className="tile-label">Reclaimed</dt>
        <dd className="telemetry-kv-val">{binaryBytes(janitor.total_reclaimed_bytes)}</dd>
        {breakdown !== undefined && <div className="telemetry-kv-sub">{breakdown}</div>}
      </div>
      <div>
        <dt className="tile-label">Actions</dt>
        <dd className="telemetry-kv-val">{String(janitor.actions_count)}</dd>
        {janitor.skipped_locked > 0 && (
          <div className="telemetry-kv-sub">{`${String(janitor.skipped_locked)} locked skipped`}</div>
        )}
      </div>
    </dl>
  );
}

export function DiskJanitorSection(props: {
  readonly janitor: DiskJanitorStatus;
  readonly now: number;
}): ReactElement {
  const { janitor, now } = props;
  return (
    <section className="host-telemetry host-telemetry-janitor" data-telemetry="disk-janitor">
      <div className="host-telemetry-head">
        <div className="host-telemetry-title-group">
          <h3 className="host-telemetry-title">Disk janitor</h3>
          <span className="host-telemetry-age">{formatRelativeAge(now - janitor.observed_at)}</span>
        </div>
        <div className="host-telemetry-badges">
          {janitor.dry_run && <span className="telemetry-tag">Dry run</span>}
          <TelemetryPill pill={janitorPill(janitor.overall_state)} />
        </div>
      </div>
      <Summary janitor={janitor} />
      <Mounts janitor={janitor} />
      {(janitor.warnings.length > 0 || janitor.errors.length > 0) && (
        <ul className="telemetry-alerts">
          {janitor.errors.map((error) => (
            <li key={`e:${error}`} className="telemetry-alert telemetry-alert-error">
              {error}
            </li>
          ))}
          {janitor.warnings.map((warning) => (
            <li key={`w:${warning}`} className="telemetry-alert telemetry-alert-warn">
              {warning}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

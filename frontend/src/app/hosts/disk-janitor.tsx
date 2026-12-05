// Host card section: disk janitor state, reclaimed space and watched mounts.
import type { ReactElement } from "react";

import { binaryBytes } from "../../format";
import type { DiskJanitorState, DiskJanitorStatus } from "../../host-telemetry";
import { formatRelativeAge } from "../../time";
import { CODE, TILE_LABEL } from "../ui/dashboard";
import { janitorPill, reclaimBreakdown, usageText } from "./telemetry-model";
import { TelemetryPill } from "./telemetry-pill";
import {
  AGE,
  alertClass,
  BADGES,
  HEAD,
  KV,
  KV_SUB,
  KV_VALUE,
  SECTION,
  Tag,
  TITLE,
  TITLE_GROUP,
} from "./telemetry-ui";

function MountRow(props: {
  readonly path: string;
  readonly meta: string;
  readonly usage: string;
  readonly state: DiskJanitorState;
  readonly error?: string | null;
}): ReactElement {
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1 rounded-md border border-line bg-page px-2 py-[5px] text-[12px]">
      <div className="inline-flex min-w-0 items-baseline gap-1.5">
        <code className={`${CODE} text-[11.5px] text-ink`}>{props.path}</code>
        <span className="text-[11px] text-ink-muted">{props.meta}</span>
      </div>
      <div className="ml-auto inline-flex items-center gap-2">
        {props.usage !== "" && (
          <span className="text-[11.5px] text-ink-secondary tabular-nums">{props.usage}</span>
        )}
        <TelemetryPill pill={janitorPill(props.state)} />
      </div>
      {props.error !== null && props.error !== undefined && (
        <div className={alertClass("error", "flex-[1_0_100%]")} data-alert="error">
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
    <ul className="mx-0 mt-2.5 mb-0 flex list-none flex-col gap-1.5 p-0">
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
    <dl className={KV}>
      <div title={breakdown}>
        <dt className={TILE_LABEL}>Reclaimed</dt>
        <dd className={KV_VALUE}>{binaryBytes(janitor.total_reclaimed_bytes)}</dd>
        {breakdown !== undefined && <div className={KV_SUB}>{breakdown}</div>}
      </div>
      <div>
        <dt className={TILE_LABEL}>Actions</dt>
        <dd className={KV_VALUE}>{String(janitor.actions_count)}</dd>
        {janitor.skipped_locked > 0 && (
          <div className={KV_SUB}>{`${String(janitor.skipped_locked)} locked skipped`}</div>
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
    <section className={SECTION} data-telemetry="disk-janitor">
      <div className={HEAD}>
        <div className={TITLE_GROUP}>
          <h3 className={TITLE}>Disk janitor</h3>
          <span className={AGE}>{formatRelativeAge(now - janitor.observed_at)}</span>
        </div>
        <div className={BADGES}>
          {janitor.dry_run && <Tag>Dry run</Tag>}
          <TelemetryPill pill={janitorPill(janitor.overall_state)} />
        </div>
      </div>
      <Summary janitor={janitor} />
      <Mounts janitor={janitor} />
      {(janitor.warnings.length > 0 || janitor.errors.length > 0) && (
        <ul className="mx-0 mt-2 mb-0 flex list-none flex-col gap-[5px] p-0">
          {janitor.errors.map((error) => (
            <li key={`e:${error}`} className={alertClass("error")} data-alert="error">
              {error}
            </li>
          ))}
          {janitor.warnings.map((warning) => (
            <li key={`w:${warning}`} className={alertClass("warn")} data-alert="warn">
              {warning}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

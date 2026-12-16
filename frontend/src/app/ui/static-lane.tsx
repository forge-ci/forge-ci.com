import type { ReactElement } from "react";

import type { HostSlots, StaticSlots } from "../../api";
import type { StaticLaneStatusKind } from "../../host-telemetry";
import { cn } from "../cn";

export const APP_INSTALL_URL = "https://github.com/apps/forge-quick-runners/installations/new";
export const GRADUATION_DOC_URL =
  "https://github.com/forge-ci/gh-runner/blob/main/docs/static-to-dynamic-graduation.md";
export const GRADUATION_DOC_LABEL = "docs/static-to-dynamic-graduation.md";

export interface StaticLaneReasonInfo {
  readonly blocker?: string | null | undefined;
  readonly reason?: string | null | undefined;
  readonly discovered_installation_id?: number | null | undefined;
}

export function isReadyForDynamicJit(status: StaticLaneStatusKind): boolean {
  return status === "ready_for_dynamic_jit" || status === "exemption_stale";
}

export function staticLaneStatusLabel(status: StaticLaneStatusKind): string {
  switch (status) {
    case "unprovisioned":
      return "Unprovisioned";
    case "ready_for_dynamic_jit":
    case "exemption_stale":
      return "Ready for dynamic JIT";
    case "standing":
      return "Standing";
  }
}

export function staticLaneTooltip(info: StaticLaneReasonInfo): string | undefined {
  const blocker = typeof info.blocker === "string" && info.blocker.length > 0 ? info.blocker : null;
  const reason = typeof info.reason === "string" && info.reason.length > 0 ? info.reason : null;
  const installId =
    typeof info.discovered_installation_id === "number" && info.discovered_installation_id > 0
      ? `installation_id=${String(info.discovered_installation_id)}`
      : null;
  const head = blocker !== null && reason !== null ? `${blocker}: ${reason}` : (reason ?? blocker);
  const parts = [head, installId].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function safeInstallUrl(url: string | null | undefined): string {
  return typeof url === "string" && url.startsWith("https://") && !/[\s<>"']/.test(url)
    ? url
    : APP_INSTALL_URL;
}

export function StaticBadge(): ReactElement {
  return (
    <span
      data-static-badge=""
      className="inline-flex flex-none items-center rounded border border-line bg-surface px-1.5 py-px text-[10px] font-semibold tracking-[0.04em] text-ink-secondary uppercase"
    >
      STATIC
    </span>
  );
}

const STATUS_TONE: Readonly<Record<StaticLaneStatusKind, string>> = {
  standing: "border-line bg-surface text-ink-secondary",
  unprovisioned: "border-warning/40 bg-warning-wash text-warning-ink",
  ready_for_dynamic_jit: "border-good/40 bg-surface text-good-ink",
  exemption_stale: "border-good/40 bg-surface text-good-ink",
};

export function StaticStatusPill(props: {
  readonly status: StaticLaneStatusKind;
  readonly title?: string | undefined;
}): ReactElement {
  const { status, title } = props;
  return (
    <span
      data-static-status={status}
      title={title}
      className={cn(
        "inline-flex flex-none items-center rounded-full border px-1.5 py-px text-[11px] font-medium whitespace-nowrap",
        STATUS_TONE[status],
      )}
    >
      {staticLaneStatusLabel(status)}
    </span>
  );
}

export function hostStaticSlots(slots: HostSlots): readonly StaticSlots[] {
  const list = slots.static_lanes ?? [];
  if (list.length > 0) {
    return list.filter(
      (lane) =>
        lane.cap !== 0 ||
        (lane.status !== undefined && lane.status !== null && lane.status !== "standing"),
    );
  }
  const fixed = slots.static;
  return fixed !== null && fixed.cap !== 0 ? [fixed] : [];
}

export function formatStaticActivity(fixed: StaticSlots): string {
  const base =
    fixed.busy === null
      ? `${String(fixed.cap ?? "—")} static · activity unavailable`
      : fixed.cap === null
        ? `${String(fixed.busy)} busy`
        : `${String(fixed.busy)} busy / ${String(fixed.cap)} static`;
  return fixed.idle !== null && fixed.idle !== undefined
    ? `${base} · ${String(fixed.idle)} idle`
    : base;
}

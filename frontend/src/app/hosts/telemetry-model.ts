// What the host telemetry sections show, as plain values.
import { binaryBytes, mhz, pct, watts } from "../../format";
import type {
  BtrfsLayerAccounting,
  DeployModePhase,
  DeployModeStatus,
  DiskJanitorState,
  HostPowerStatus,
  PowerProfile,
} from "../../host-telemetry";

export type PillTone = "ok" | "active" | "warn" | "error" | "muted";

export interface PillView {
  readonly tone: PillTone;
  readonly icon: string;
  readonly label: string;
}

const DEPLOY_PHASES: Record<DeployModePhase, readonly [PillTone, string, string]> = {
  idle: ["muted", "○", "Idle"],
  armed: ["active", "◐", "Armed"],
  draining: ["active", "◐", "Draining"],
  resetting: ["active", "◐", "Resetting"],
  switching: ["active", "◐", "Switching"],
  rebooting: ["active", "◐", "Rebooting"],
  verifying: ["active", "◐", "Verifying"],
  rolling_back: ["warn", "▲", "Rolling back"],
  done: ["ok", "●", "Done"],
  rolled_back: ["error", "▲", "Rolled back"],
  failed: ["error", "▲", "Failed"],
  expired: ["error", "▲", "Expired"],
  cancelled: ["muted", "○", "Cancelled"],
  unknown: ["muted", "○", "Unknown"],
};

/** The deploy phase as a pill. A status is never shown by color alone. */
export function deployPill(status: DeployModeStatus, prefix?: string): PillView {
  const [tone, icon, label] = DEPLOY_PHASES[status.phase];
  return { tone, icon, label: prefix === undefined ? label : `${prefix} · ${label}` };
}

const JANITOR_STATES: Record<DiskJanitorState, readonly [PillTone, string, string]> = {
  ok: ["ok", "●", "OK"],
  warn: ["warn", "▲", "Warn"],
  prune: ["warn", "▲", "Prune"],
  emergency: ["error", "✖", "Emergency"],
};

export function janitorPill(state: DiskJanitorState, prefix?: string): PillView {
  const [tone, icon, label] = JANITOR_STATES[state];
  return { tone, icon, label: prefix === undefined ? label : `${prefix} · ${label}` };
}

const POWER_PROFILE_LABELS: Record<PowerProfile, string> = {
  performance: "Performance",
  balanced: "Balanced",
  eco: "Eco",
  custom: "Custom",
  unmanaged: "Unmanaged",
};

export function powerProfileLabel(profile: PowerProfile): string {
  return POWER_PROFILE_LABELS[profile];
}

export function powerDriftPill(power: HostPowerStatus): PillView {
  return power.policy_drift
    ? { tone: "warn", icon: "▲", label: "Drifted" }
    : { tone: "ok", icon: "●", label: "In sync" };
}

export function powerBadgePill(power: HostPowerStatus): PillView {
  const label = powerProfileLabel(power.profile);
  const draw = power.cpu_power_w !== null ? ` · ${watts(power.cpu_power_w)}` : "";
  if (power.policy_drift) {
    return { tone: "warn", icon: "▲", label: `${label}${draw}` };
  }
  const tone: PillTone =
    power.profile === "eco" ? "ok" : power.profile === "unmanaged" ? "muted" : "active";
  return { tone, icon: power.profile === "unmanaged" ? "○" : "●", label: `${label}${draw}` };
}

export interface PowerMetaItem {
  readonly label: string;
  readonly value: string;
}

function chassisSummary(power: HostPowerStatus): string | undefined {
  if (power.chassis_cap_w === null && power.chassis_power_w === null) return undefined;
  const live = power.chassis_power_w !== null ? watts(power.chassis_power_w) : "—";
  const cap = power.chassis_cap_w !== null ? ` / ${watts(power.chassis_cap_w)} cap` : "";
  return `${live}${cap}`;
}

function circuitSummary(power: HostPowerStatus): string | undefined {
  const parts: string[] = [];
  if (power.circuit_name !== null) parts.push(power.circuit_name);
  if (power.circuit_max_continuous_w !== null) {
    parts.push(`${watts(power.circuit_max_continuous_w)} max`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function powerPolicyMeta(power: HostPowerStatus): PowerMetaItem[] {
  const items: PowerMetaItem[] = [{ label: "Profile", value: powerProfileLabel(power.profile) }];
  if (power.cpu_cap_w !== null) {
    const pl2 =
      power.cpu_short_term_cap_w !== null ? ` (PL2 ${watts(power.cpu_short_term_cap_w)})` : "";
    items.push({ label: "RAPL cap", value: `${watts(power.cpu_cap_w)}${pl2}` });
  }
  const chassis = chassisSummary(power);
  if (chassis !== undefined) items.push({ label: "iDRAC chassis", value: chassis });
  if (power.c_states_enabled !== null) {
    items.push({ label: "C-states", value: power.c_states_enabled ? "On" : "Off" });
  }
  if (power.governor !== null) {
    const boost =
      power.boost_enabled === null ? "" : power.boost_enabled ? " · boost on" : " · boost off";
    items.push({ label: "Governor", value: `${power.governor}${boost}` });
  }
  if (power.avg_freq_mhz !== null) {
    items.push({ label: "Avg clock", value: mhz(power.avg_freq_mhz) });
  }
  const circuit = circuitSummary(power);
  if (circuit !== undefined) items.push({ label: "Circuit", value: circuit });
  return items;
}

export type DeployMetaItem =
  | { readonly kind: "code" | "value"; readonly label: string; readonly value: string }
  | { readonly kind: "tag"; readonly label: string; readonly warn: boolean };

/** The facts under a deploy mode heading, in display order. Labels are unique. */
export function deployMeta(status: DeployModeStatus): DeployMetaItem[] {
  const items: DeployMetaItem[] = [];
  const value = (label: string, text: string): void => {
    items.push({ kind: "value", label, value: text });
  };
  if (status.ref !== null) items.push({ kind: "code", label: "Ref", value: status.ref });
  if (status.deploy_id !== null) items.push({ kind: "code", label: "ID", value: status.deploy_id });
  if (status.redeploy_mode !== null) value("Mode", status.redeploy_mode);
  if (status.clear_probes > 0 || status.phase === "draining") {
    value("Clear probes", String(status.clear_probes));
  }
  if (status.needs_reboot) items.push({ kind: "tag", label: "Reboot required", warn: true });
  if (status.held_external_drain) {
    items.push({ kind: "tag", label: "External drain held", warn: false });
  }
  if (status.switch_attempts > 0) value("Switches", String(status.switch_attempts));
  if (status.rollback_attempts > 0) value("Rollbacks", String(status.rollback_attempts));
  if (status.cold_reset_components.length > 0) {
    items.push({
      kind: "code",
      label: "Cold reset",
      value: status.cold_reset_components.join(", "),
    });
  }
  return items;
}

export function formatGiB(value: number): string {
  return `${value.toFixed(value >= 100 ? 0 : 1)} GiB`;
}

export function formatLayerName(name: string): string {
  return name.replace(/_/g, " ");
}

export function formatNullableBytes(value: number | null): string {
  return value === null ? "—" : binaryBytes(value);
}

export interface BtrfsRow {
  readonly name: string;
  /** Shown as a tag unless the numbers come from btrfs itself. */
  readonly source: string;
  readonly exclusive: string;
  readonly shared: string;
  /** Bar segment widths, as a percentage of the largest layer. */
  readonly exclusivePct: number;
  readonly sharedPct: number;
  readonly title: string;
}

/** One row per layer, largest first; bars are scaled to the largest layer. */
export function btrfsRows(layers: BtrfsLayerAccounting["layers"]): BtrfsRow[] {
  const size = (u: BtrfsLayerAccounting["layers"][string]): number =>
    u.total_bytes ?? (u.exclusive_bytes ?? 0) + (u.shared_bytes ?? 0);
  const entries = Object.entries(layers).sort(([aName, a], [bName, b]) =>
    size(b) !== size(a) ? size(b) - size(a) : aName.localeCompare(bName),
  );
  const maxBytes = Math.max(
    1,
    ...entries.map(([, u]) =>
      Math.max(u.total_bytes ?? 0, (u.exclusive_bytes ?? 0) + (u.shared_bytes ?? 0)),
    ),
  );
  return entries.map(([name, usage]) => {
    const exclusivePct = Math.min(100, ((usage.exclusive_bytes ?? 0) / maxBytes) * 100);
    const sharedPct = Math.min(100 - exclusivePct, ((usage.shared_bytes ?? 0) / maxBytes) * 100);
    const exclusive = formatNullableBytes(usage.exclusive_bytes);
    const shared = formatNullableBytes(usage.shared_bytes);
    return {
      name: formatLayerName(name),
      source: usage.source,
      exclusive,
      shared,
      exclusivePct,
      sharedPct,
      title: `${formatLayerName(name)}: ${exclusive} exclusive, ${shared} shared (${usage.source})`,
    };
  });
}

/** "docker builder: 2.0 KiB · …", largest first; undefined when nothing was reclaimed. */
export function reclaimBreakdown(map: Readonly<Record<string, number>>): string | undefined {
  const parts = Object.entries(map)
    .filter(([, bytes]) => bytes > 0)
    .sort(([, a], [, b]) => b - a)
    .map(([key, bytes]) => `${formatLayerName(key)}: ${binaryBytes(bytes)}`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** "77% used · 712 GiB / 930 GiB · 4.8% unalloc", or "missing". */
export function usageText(usage: {
  readonly present: boolean;
  readonly used_pct: number | null;
  readonly used_gib: number | null;
  readonly total_gib: number | null;
  readonly unallocated_pct?: number | null;
}): string {
  if (!usage.present) return "missing";
  const parts: string[] = [];
  if (usage.used_pct !== null) parts.push(`${pct(usage.used_pct)} used`);
  if (usage.used_gib !== null && usage.total_gib !== null) {
    parts.push(`${formatGiB(usage.used_gib)} / ${formatGiB(usage.total_gib)}`);
  }
  if (usage.unallocated_pct !== null && usage.unallocated_pct !== undefined) {
    parts.push(`${pct(usage.unallocated_pct)} unalloc`);
  }
  return parts.join(" · ");
}

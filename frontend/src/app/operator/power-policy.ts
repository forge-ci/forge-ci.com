// Pure parser and comment-preserving patcher for host power blocks and shared
// electrical circuits in `policy/fleet.yaml`.
import type { PowerProfile } from "../../host-telemetry";

export interface PowerPreset {
  readonly id: "eco" | "balanced" | "performance";
  readonly label: string;
  readonly profile: PowerProfile;
  readonly raplPkgWatts: number;
  readonly raplShortTermWatts: number;
  readonly chassisPowerCapWatts: number;
}

export const POWER_PRESETS: readonly PowerPreset[] = [
  {
    id: "eco",
    label: "Eco (95 W/pkg)",
    profile: "eco",
    raplPkgWatts: 95,
    raplShortTermWatts: 110,
    chassisPowerCapWatts: 392,
  },
  {
    id: "balanced",
    label: "Balanced (120 W/pkg)",
    profile: "balanced",
    raplPkgWatts: 120,
    raplShortTermWatts: 140,
    chassisPowerCapWatts: 480,
  },
  {
    id: "performance",
    label: "Performance (150 W/pkg)",
    profile: "performance",
    raplPkgWatts: 150,
    raplShortTermWatts: 180,
    chassisPowerCapWatts: 600,
  },
];

export interface PolicyHostPower {
  readonly name: string;
  readonly profile: PowerProfile | null;
  readonly sockets: number | null;
  readonly baselineTdpWatts: number | null;
  readonly raplPkgWatts: number | null;
  readonly raplShortTermWatts: number | null;
  readonly chassisPowerCapWatts: number | null;
  readonly hasPowerBlock: boolean;
}

export interface PolicyCircuit {
  readonly name: string;
  readonly maxContinuousWatts: number | null;
  readonly hosts: readonly string[];
  readonly combinedChassisCapWatts: number;
  readonly overBudget: boolean;
}

export interface ParsedFleetPowerPolicy {
  readonly hosts: readonly PolicyHostPower[];
  readonly circuits: readonly PolicyCircuit[];
}

interface Span {
  readonly start: number;
  readonly end: number;
  readonly indent: number;
}

interface ListItemSpan extends Span {
  readonly name: string;
  readonly fieldIndent: number;
}

const PROFILE_MAP = new Map<string, PowerProfile>(
  (["performance", "balanced", "eco", "custom", "unmanaged"] as const).map((p) => [p, p]),
);

const indentOf = (line: string): number => line.length - line.trimStart().length;
const isContentLine = (line: string): boolean => {
  const trimmed = line.trim();
  return trimmed.length > 0 && !trimmed.startsWith("#");
};
const stripComment = (value: string): string => {
  const hash = value.indexOf("#");
  return (hash >= 0 ? value.slice(0, hash) : value).trim();
};

function parseScalarInt(raw: string | null): number | null {
  if (raw === null) return null;
  const cleaned = stripComment(raw).replace(/^["']|["']$/g, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const parsed = Number.parseInt(cleaned, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseScalarString(raw: string | null): string | null {
  if (raw === null) return null;
  const cleaned = stripComment(raw)
    .replace(/^["']|["']$/g, "")
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function parseInlineList(raw: string): string[] {
  const cleaned = stripComment(raw);
  if (!cleaned.startsWith("[") || !cleaned.endsWith("]")) return [];
  return cleaned
    .slice(1, -1)
    .split(",")
    .map((item) => item.trim().replace(/^["']|["']$/g, ""))
    .filter((item) => item.length > 0);
}

function findBlockEnd(
  lines: readonly string[],
  start: number,
  limit: number,
  indent: number,
): number {
  let end = start + 1;
  while (end < limit) {
    const next = lines[end] ?? "";
    if (isContentLine(next) && indentOf(next) <= indent) break;
    end += 1;
  }
  return end;
}

function findTopLevelSection(lines: readonly string[], key: string): Span | null {
  const prefix = `${key}:`;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (indentOf(line) !== 0) continue;
    const trimmed = line.trim();
    if (trimmed === prefix || trimmed.startsWith(`${prefix} `)) {
      return { start: i, end: findBlockEnd(lines, i, lines.length, 0), indent: 0 };
    }
  }
  return null;
}

function findNamedListItems(lines: readonly string[], section: Span): ListItemSpan[] {
  const items: ListItemSpan[] = [];
  let itemIndent: number | null = null;
  for (let i = section.start + 1; i < section.end; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed.startsWith("- ")) continue;
    const ind = indentOf(line);
    itemIndent ??= ind;
    if (ind !== itemIndent) continue;
    const match = /^name:\s*(.+)$/.exec(trimmed.slice(2).trim());
    const name = parseScalarString(match?.[1] ?? null);
    if (name !== null) {
      items.push({ name, start: i, end: section.end, indent: ind, fieldIndent: ind + 2 });
    }
  }
  return items.map((item, idx) => ({ ...item, end: items[idx + 1]?.start ?? section.end }));
}

function findKey(
  lines: readonly string[],
  scope: Span,
  fieldIndent: number,
  key: string,
): Span | null {
  const regex = new RegExp(`^${key}:(?:\\s|$)`);
  for (let i = scope.start + 1; i < scope.end; i += 1) {
    const line = lines[i] ?? "";
    if (!isContentLine(line)) continue;
    const ind = indentOf(line);
    if (ind < fieldIndent) break;
    if (ind === fieldIndent && regex.test(line.trim())) {
      return { start: i, end: findBlockEnd(lines, i, scope.end, fieldIndent), indent: fieldIndent };
    }
  }
  return null;
}

function readValue(lines: readonly string[], span: Span | null, key: string): string | null {
  if (span === null) return null;
  const line = lines[span.start] ?? "";
  const idx = line.indexOf(`${key}:`);
  return idx < 0 ? null : line.slice(idx + key.length + 1);
}

function readField(
  lines: readonly string[],
  scope: Span,
  fieldIndent: number,
  key: string,
): string | null {
  return readValue(lines, findKey(lines, scope, fieldIndent, key), key);
}

function parseHostPower(lines: readonly string[], item: ListItemSpan): PolicyHostPower {
  const powerSpan = findKey(lines, item, item.fieldIndent, "power");
  if (powerSpan === null) {
    return {
      name: item.name,
      profile: null,
      sockets: null,
      baselineTdpWatts: null,
      raplPkgWatts: null,
      raplShortTermWatts: null,
      chassisPowerCapWatts: null,
      hasPowerBlock: false,
    };
  }
  const childIndent = item.fieldIndent + 2;
  const grandIndent = childIndent + 2;
  const profileStr = parseScalarString(readField(lines, powerSpan, childIndent, "profile"));
  const cpuSpan = findKey(lines, powerSpan, childIndent, "cpu");
  const chassisSpan = findKey(lines, powerSpan, childIndent, "chassis");
  const rawRaplPkg =
    cpuSpan !== null
      ? readField(lines, cpuSpan, grandIndent, "rapl_pkg_watts")
      : readField(lines, powerSpan, childIndent, "rapl_pkg_watts");
  const rawRaplShort =
    cpuSpan !== null ? readField(lines, cpuSpan, grandIndent, "rapl_short_term_watts") : null;
  const rawChassisCap =
    chassisSpan !== null ? readField(lines, chassisSpan, grandIndent, "power_cap_watts") : null;

  return {
    name: item.name,
    profile: profileStr === null ? null : (PROFILE_MAP.get(profileStr) ?? null),
    sockets: parseScalarInt(readField(lines, powerSpan, childIndent, "sockets")),
    baselineTdpWatts: parseScalarInt(
      readField(lines, powerSpan, childIndent, "baseline_tdp_watts"),
    ),
    raplPkgWatts: parseScalarInt(rawRaplPkg),
    raplShortTermWatts: parseScalarInt(rawRaplShort),
    chassisPowerCapWatts: parseScalarInt(rawChassisCap),
    hasPowerBlock: true,
  };
}

function parseCircuitHosts(lines: readonly string[], item: ListItemSpan): string[] {
  const hostsSpan = findKey(lines, item, item.fieldIndent, "hosts");
  if (hostsSpan === null) return [];
  const rawInline = readValue(lines, hostsSpan, "hosts");
  if (rawInline !== null) {
    const inline = parseInlineList(rawInline);
    if (inline.length > 0) return inline;
  }
  const list: string[] = [];
  for (let i = hostsSpan.start + 1; i < hostsSpan.end; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed.startsWith("- ")) continue;
    const name = parseScalarString(trimmed.slice(2));
    if (name !== null) list.push(name);
  }
  return list;
}

/** Extract configured host power settings and shared circuits from `fleet.yaml` source. */
export function parseFleetPowerPolicy(source: string): ParsedFleetPowerPolicy {
  const lines = source.split(/\r?\n/);
  const hostsSection = findTopLevelSection(lines, "hosts");
  const hosts =
    hostsSection === null
      ? []
      : findNamedListItems(lines, hostsSection).map((item) => parseHostPower(lines, item));
  const byName = new Map(hosts.map((host) => [host.name, host]));

  const circuitsSection =
    findTopLevelSection(lines, "power_circuits") ?? findTopLevelSection(lines, "circuits");
  const circuits: PolicyCircuit[] =
    circuitsSection === null
      ? []
      : findNamedListItems(lines, circuitsSection).map((item) => {
          const maxContinuousWatts = parseScalarInt(
            readField(lines, item, item.fieldIndent, "max_continuous_watts"),
          );
          const memberHosts = parseCircuitHosts(lines, item);
          const combinedChassisCapWatts = memberHosts.reduce(
            (sum, hostName) => sum + (byName.get(hostName)?.chassisPowerCapWatts ?? 0),
            0,
          );
          return {
            name: item.name,
            maxContinuousWatts,
            hosts: memberHosts,
            combinedChassisCapWatts,
            overBudget: maxContinuousWatts !== null && combinedChassisCapWatts > maxContinuousWatts,
          };
        });

  return { hosts, circuits };
}

function replaceScalarLine(line: string, key: string, nextValue: string): string {
  const idx = line.indexOf(`${key}:`);
  if (idx < 0) return line;
  const prefix = line.slice(0, idx + key.length + 1);
  const rest = line.slice(idx + key.length + 1);
  const hash = rest.indexOf("#");
  if (hash < 0) return `${prefix} ${nextValue}`;
  const before = rest.slice(0, hash);
  const gap = before.slice(before.trimEnd().length);
  return `${prefix} ${nextValue}${gap.length > 0 ? gap : " "}${rest.slice(hash)}`;
}

function lastNonBlankBefore(lines: readonly string[], scope: Span): number {
  let pos = scope.end - 1;
  while (pos > scope.start && (lines[pos] ?? "").trim().length === 0) pos -= 1;
  return pos + 1;
}

function upsertKey(
  lines: string[],
  scope: Span,
  fieldIndent: number,
  entry: { readonly key: string; readonly value: string },
): number {
  const existing = findKey(lines, scope, fieldIndent, entry.key);
  if (existing !== null) {
    lines[existing.start] = replaceScalarLine(lines[existing.start] ?? "", entry.key, entry.value);
    return 0;
  }
  lines.splice(
    lastNonBlankBefore(lines, scope),
    0,
    `${" ".repeat(fieldIndent)}${entry.key}: ${entry.value}`,
  );
  return 1;
}

function patchCpuBlock(lines: string[], powerScope: Span, preset: PowerPreset): number {
  const childIndent = powerScope.indent + 2;
  const grandIndent = childIndent + 2;
  const cpuSpan = findKey(lines, powerScope, childIndent, "cpu");
  if (cpuSpan !== null) {
    const added = upsertKey(lines, cpuSpan, grandIndent, {
      key: "rapl_pkg_watts",
      value: String(preset.raplPkgWatts),
    });
    const updatedCpu: Span = { ...cpuSpan, end: cpuSpan.end + added };
    const shortTerm = findKey(lines, updatedCpu, grandIndent, "rapl_short_term_watts");
    if (shortTerm !== null) {
      lines[shortTerm.start] = replaceScalarLine(
        lines[shortTerm.start] ?? "",
        "rapl_short_term_watts",
        String(preset.raplShortTermWatts),
      );
    }
    return added;
  }
  const flatRapl = findKey(lines, powerScope, childIndent, "rapl_pkg_watts");
  if (flatRapl !== null) {
    lines[flatRapl.start] = replaceScalarLine(
      lines[flatRapl.start] ?? "",
      "rapl_pkg_watts",
      String(preset.raplPkgWatts),
    );
    return 0;
  }
  lines.splice(
    lastNonBlankBefore(lines, powerScope),
    0,
    `${" ".repeat(childIndent)}cpu:`,
    `${" ".repeat(grandIndent)}rapl_pkg_watts: ${String(preset.raplPkgWatts)}`,
    `${" ".repeat(grandIndent)}rapl_short_term_watts: ${String(preset.raplShortTermWatts)}`,
  );
  return 3;
}

function patchChassisBlock(lines: string[], powerScope: Span, preset: PowerPreset): void {
  const childIndent = powerScope.indent + 2;
  const grandIndent = childIndent + 2;
  const chassisSpan = findKey(lines, powerScope, childIndent, "chassis");
  if (chassisSpan !== null) {
    upsertKey(lines, chassisSpan, grandIndent, {
      key: "power_cap_watts",
      value: String(preset.chassisPowerCapWatts),
    });
    return;
  }
  lines.splice(
    lastNonBlankBefore(lines, powerScope),
    0,
    `${" ".repeat(childIndent)}chassis:`,
    `${" ".repeat(grandIndent)}power_cap_watts: ${String(preset.chassisPowerCapWatts)}`,
  );
}

/**
 * Patch a single host's `power` block in `fleet.yaml` with `preset`, preserving
 * comments, anchors, and all unrelated formatting.
 */
export function applyHostPowerPreset(
  source: string,
  hostName: string,
  preset: PowerPreset,
): string {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  const hostsSection = findTopLevelSection(lines, "hosts");
  if (hostsSection === null) return source;
  const hostItem = findNamedListItems(lines, hostsSection).find((item) => item.name === hostName);
  if (hostItem === undefined) return source;

  const powerSpan = findKey(lines, hostItem, hostItem.fieldIndent, "power");
  if (powerSpan === null) {
    const pad = " ".repeat(hostItem.fieldIndent);
    const pad2 = " ".repeat(hostItem.fieldIndent + 2);
    const pad4 = " ".repeat(hostItem.fieldIndent + 4);
    const lanesSpan = findKey(lines, hostItem, hostItem.fieldIndent, "lanes");
    const insertAt = lanesSpan !== null ? lanesSpan.start : lastNonBlankBefore(lines, hostItem);
    lines.splice(
      insertAt,
      0,
      `${pad}power:`,
      `${pad2}profile: ${preset.profile}`,
      `${pad2}cpu:`,
      `${pad4}rapl_pkg_watts: ${String(preset.raplPkgWatts)}`,
      `${pad4}rapl_short_term_watts: ${String(preset.raplShortTermWatts)}`,
      `${pad2}chassis:`,
      `${pad4}power_cap_watts: ${String(preset.chassisPowerCapWatts)}`,
    );
    return lines.join(eol);
  }

  let end = powerSpan.end;
  end += upsertKey(lines, { ...powerSpan, end }, hostItem.fieldIndent + 2, {
    key: "profile",
    value: preset.profile,
  });
  end += patchCpuBlock(lines, { ...powerSpan, end }, preset);
  patchChassisBlock(lines, { ...powerSpan, end }, preset);
  return lines.join(eol);
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;
const BINARY_BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB"] as const;
const COUNT_UNITS = ["", "k", "M"] as const;

/** Decimal byte size (1 KB = 1000 B), as network and disk tools report rates. */
export function bytes(value: number, digits = 1): string {
  let v = value;
  let unit = 0;
  while (Math.abs(v) >= 1000 && unit < BYTE_UNITS.length - 1) {
    v /= 1000;
    unit += 1;
  }
  return `${v.toFixed(unit === 0 ? 0 : digits)} ${BYTE_UNITS[unit] ?? "B"}`;
}

/** Binary byte size (1 KiB = 1024 B), for filesystem and disk reclamation metrics. */
export function binaryBytes(value: number, digits = 1): string {
  let v = value;
  let unit = 0;
  while (Math.abs(v) >= 1024 && unit < BINARY_BYTE_UNITS.length - 1) {
    v /= 1024;
    unit += 1;
  }
  const precision = unit === 0 ? 0 : Math.abs(v) >= 100 ? 0 : digits;
  return `${v.toFixed(precision)} ${BINARY_BYTE_UNITS[unit] ?? "B"}`;
}

export function rate(value: number): string {
  return `${bytes(value)}/s`;
}

/** Use one throughput unit and enough precision to distinguish adjacent ticks. */
export function rateTicks(ticks: readonly number[]): string[] {
  const steps = ticks.slice(1).map((value, i) => Math.abs(value - (ticks[i] ?? value)));
  const step = Math.min(...steps.filter((value) => value > 0));
  const unit = Number.isFinite(step)
    ? Math.max(0, Math.min(BYTE_UNITS.length - 1, Math.floor(Math.log10(step) / 3)))
    : 0;
  const scale = 1000 ** unit;
  const digits = Number.isFinite(step)
    ? Math.max(0, Math.min(12, Math.ceil(-Math.log10(step / scale))))
    : 0;
  return ticks.map((value) => `${(value / scale).toFixed(digits)} ${BYTE_UNITS[unit] ?? "B"}/s`);
}

export function gib(value: number): string {
  return `${(value / 2 ** 30).toFixed(value >= 100 * 2 ** 30 ? 0 : 1)} GiB`;
}

export function pct(value: number): string {
  return `${value.toFixed(value >= 10 ? 0 : 1)}%`;
}

export function count(value: number): string {
  return String(Math.round(value));
}

export function integerTicks(ticks: readonly number[]): string[] {
  return ticks.map((v) => (Math.abs(v - Math.round(v)) < 1e-6 ? String(Math.round(v)) : ""));
}

export function celsius(value: number): string {
  return `${value.toFixed(value >= 100 ? 0 : 1)} °C`;
}

export function celsiusTicks(ticks: readonly number[]): string[] {
  return ticks.map((v) => `${String(Math.round(v))} °C`);
}

export function watts(value: number): string {
  const digits = Math.abs(value) >= 100 || Math.abs(value - Math.round(value)) < 0.05 ? 0 : 1;
  return `${value.toFixed(digits)} W`;
}

export function wattsTicks(ticks: readonly number[]): string[] {
  return ticks.map((v) => `${String(Math.round(v))} W`);
}

export function mhz(value: number): string {
  return `${String(Math.round(value))} MHz`;
}

export function ratio(value: number): string {
  return value.toFixed(2);
}

/** Format a disk flush rate in flushes per second (`f/s`), matching `iostat -x`. */
export function flushRate(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0 f/s";
  if (value < 0.1) return `${value.toFixed(2)} f/s`;
  if (value < 100) return `${value.toFixed(1)} f/s`;
  if (value < 1000) return `${value.toFixed(0)} f/s`;
  let v = value;
  let unit = 0;
  while (v >= 1000 && unit < COUNT_UNITS.length - 1) {
    v /= 1000;
    unit += 1;
  }
  const digits = v >= 100 ? 0 : 1;
  return `${v.toFixed(digits)}${COUNT_UNITS[unit] ?? ""} f/s`;
}

function tickDigits(scaledStep: number): number {
  for (let digits = 0; digits <= 3; digits += 1) {
    const shifted = scaledStep * 10 ** digits;
    if (shifted >= 0.5 && Math.abs(shifted - Math.round(shifted)) < 1e-6) return digits;
  }
  return Math.max(0, Math.min(3, Math.ceil(-Math.log10(scaledStep))));
}

/** Use one flush-rate scale and enough precision to distinguish adjacent ticks. */
export function flushRateTicks(ticks: readonly number[]): string[] {
  const steps = ticks.slice(1).map((value, i) => Math.abs(value - (ticks[i] ?? value)));
  const step = Math.min(...steps.filter((value) => Number.isFinite(value) && value > 0));
  if (!Number.isFinite(step)) return ticks.map(flushRate);
  const unit = Math.max(0, Math.min(COUNT_UNITS.length - 1, Math.floor(Math.log10(step) / 3)));
  const scale = 1000 ** unit;
  const suffix = COUNT_UNITS[unit] ?? "";
  const digits = tickDigits(step / scale);
  return ticks.map((value) => {
    if (!Number.isFinite(value)) return flushRate(value);
    const normalized = Math.abs(value) < 1e-12 ? 0 : value;
    if (normalized === 0 && unit > 0) return "0 f/s";
    return `${(normalized / scale).toFixed(digits)}${suffix} f/s`;
  });
}

export function duration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${String(s)}s`;
  if (s < 3600) return `${String(Math.floor(s / 60))}m`;
  if (s < 86400) return `${String(Math.floor(s / 3600))}h ${String(Math.floor((s % 3600) / 60))}m`;
  return `${String(Math.floor(s / 86400))}d ${String(Math.floor((s % 86400) / 3600))}h`;
}

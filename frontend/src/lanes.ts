// Dispatcher lanes on a runner host: configured max slots and slots running a job.

export interface RunnerLane {
  readonly name: string;
  readonly max: number;
  readonly busy: number;
  /** Compiled-seed gate mode: warm, cold, leader, elect or nokey. */
  readonly seedMode?: string;
  /** Seconds the last seed leader's compile took. */
  readonly seedCompileS?: number;
}

const SEED_MODES = new Set(["warm", "cold", "leader", "elect", "nokey"]);

function slots(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Valid lanes from a sample's `gh_lanes`, or undefined when absent. */
export function parseLanes(value: unknown): RunnerLane[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item: unknown): RunnerLane[] => {
    if (typeof item !== "object" || item === null) return [];
    const { name, max, busy, seed_mode, seed_compile_s } = item as Record<string, unknown>;
    if (typeof name !== "string" || !slots(max) || !slots(busy)) return [];
    return [
      {
        name,
        max,
        busy,
        ...(typeof seed_mode === "string" && SEED_MODES.has(seed_mode)
          ? { seedMode: seed_mode }
          : {}),
        ...(slots(seed_compile_s) ? { seedCompileS: seed_compile_s } : {}),
      },
    ];
  });
}

/** e.g. " (seed warm, compile 207s)", or "" when the lane reports no seed. */
function seedNote(l: RunnerLane): string {
  const note = [
    ...(l.seedMode === undefined ? [] : [`seed ${l.seedMode}`]),
    ...(l.seedCompileS === undefined ? [] : [`compile ${String(l.seedCompileS)}s`]),
  ];
  return note.length === 0 ? "" : ` (${note.join(", ")})`;
}

/** e.g. "obs-rust 4/6 · forge-ci 0/6 · host 4/12". */
export function laneBreakdown(
  lanes: readonly RunnerLane[],
  running: number | null,
  capacity: number | null,
): string {
  const parts = lanes.map((l) => `${l.name} ${String(l.busy)}/${String(l.max)}${seedNote(l)}`);
  const run = running === null ? "—" : String(running);
  parts.push(`host ${run}/${capacity === null ? "—" : String(capacity)}`);
  return parts.join(" · ");
}

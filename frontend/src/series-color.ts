/** Number of distinct `--series-N` color tokens defined in `styles/tokens.css`. */
export const SERIES_COLOR_COUNT = 8;

/** 1-based CSS series token slot for a 0-based host index, wrapping cleanly past 8 hosts. */
export function seriesSlot(index: number): number {
  return (((index % SERIES_COLOR_COUNT) + SERIES_COLOR_COUNT) % SERIES_COLOR_COUNT) + 1;
}

/** CSS custom property holding the series color for a 0-based host index. */
export function seriesColorVar(index: number): string {
  return `--series-${String(seriesSlot(index))}`;
}

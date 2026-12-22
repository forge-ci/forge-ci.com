import { expect, test } from "vitest";

import { SERIES_COLOR_COUNT, seriesColorVar, seriesSlot } from "./series-color";

test("seriesSlot maps 0-based indices to 1..SERIES_COLOR_COUNT and wraps cleanly", () => {
  expect(SERIES_COLOR_COUNT).toBe(8);
  expect(seriesSlot(0)).toBe(1);
  expect(seriesSlot(3)).toBe(4);
  expect(seriesSlot(7)).toBe(8);
  expect(seriesSlot(8)).toBe(1);
  expect(seriesSlot(9)).toBe(2);
  expect(seriesColorVar(0)).toBe("--series-1");
  expect(seriesColorVar(7)).toBe("--series-8");
  expect(seriesColorVar(8)).toBe("--series-1");
});

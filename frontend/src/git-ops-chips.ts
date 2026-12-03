import { node } from "./git-ops-dom";
import type { HostLaneView } from "./git-ops-view";

export type BarTone = "" | "ops-slots" | "ops-warning" | "ops-bar-stale";

export function renderProgressBar(
  label: string,
  value: number,
  max: number,
  tone: BarTone,
): HTMLElement {
  const result = node("span");
  result.className = tone === "" ? "ops-bar" : `ops-bar ${tone}`;
  const track = node("progress");
  track.max = Math.max(max, 1);
  track.value = Math.min(value, track.max);
  track.setAttribute("aria-label", label);
  result.append(track);
  return result;
}

export function renderLaneChip(lane: HostLaneView): HTMLElement {
  const chip = node("span");
  chip.className = "ops-lane-chip";
  chip.classList.toggle("ops-stale", lane.stale);
  chip.title = lane.tooltip;

  const primary = node("span");
  primary.className = "ops-lane-primary";

  const name = node("span", lane.lane);
  name.className = "ops-lane-name";

  const tone: BarTone = lane.stale
    ? "ops-bar-stale"
    : lane.nearCapacity
      ? "ops-warning"
      : "ops-slots";
  const progress = renderProgressBar(lane.ariaLabel, lane.busy, lane.max, tone);

  const slots = node("span", lane.slotsLabel);
  slots.className = "ops-lane-slots";

  primary.append(name, progress, slots);
  chip.append(primary);

  if (lane.starting > 0 || lane.queued > 0) {
    const tags = node("span");
    tags.className = "ops-lane-tags";
    if (lane.starting > 0) {
      const starting = node("span", `+${String(lane.starting)} starting`);
      starting.className = "ops-lane-tag ops-lane-starting";
      tags.append(starting);
    }
    if (lane.queued > 0) {
      const queued = node("span", `${String(lane.queued)} queued`);
      queued.className = "ops-lane-tag ops-lane-queued";
      tags.append(queued);
    }
    chip.append(tags);
  }

  return chip;
}

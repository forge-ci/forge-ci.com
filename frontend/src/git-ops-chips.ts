import { node } from "./git-ops-dom";
import type { HostLaneView, OrgLaneCapacityView, StepProgressView } from "./git-ops-view";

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

export function renderOrgLanePill(lane: OrgLaneCapacityView): HTMLElement {
  const pill = node("span");
  pill.className = "ops-org-lane-pill";
  pill.classList.toggle("ops-stale", lane.stale);
  pill.title = lane.tooltip;

  const host = node("span", lane.shortHost);
  host.className = "ops-org-lane-host";

  const tone: BarTone = lane.stale
    ? "ops-bar-stale"
    : lane.nearCapacity
      ? "ops-warning"
      : "ops-slots";
  const progress = renderProgressBar(lane.ariaLabel, lane.busy, lane.max, tone);
  const ratio = node("span", lane.ratioText);
  ratio.className = "ops-org-lane-ratio";

  pill.append(host, progress, ratio);

  if (lane.starting > 0) {
    const starting = node("span", `+${String(lane.starting)}`);
    starting.className = "ops-lane-tag ops-lane-starting";
    pill.append(starting);
  }
  if (lane.holdReason !== null) {
    const hold = node("span", lane.holdReason);
    hold.className = "ops-lane-tag ops-lane-queued";
    pill.append(hold);
  }

  return pill;
}

export function renderStepProgressBar(view: StepProgressView): HTMLElement {
  const wrap = node("div");
  wrap.className = `ops-step-cell ops-step-${view.kind}`;
  if (view.kind === "running") {
    const top = node("div");
    top.className = "ops-step-top";
    if (view.total > 0) {
      const track = node("span");
      track.className = "ops-step-track";
      track.setAttribute("aria-hidden", "true");
      const fill = node("span");
      fill.className = "ops-step-fill";
      fill.style.width = `${String(view.fillPct)}%`;
      track.append(fill);
      top.append(track);
    }
    if (view.counterText !== null) {
      const counter = node("span", view.counterText);
      counter.className = "ops-step-counter";
      top.append(counter);
    }
    const label = node("span", view.stepText);
    label.className = "ops-step-label ops-clamp-2";
    label.title =
      view.counterText !== null ? `${view.counterText} ${view.stepText}` : view.stepText;
    wrap.append(top, label);
    return wrap;
  }
  if (view.kind === "queued") {
    const top = node("div");
    top.className = "ops-step-top";
    const track = node("span");
    track.className = "ops-step-track";
    track.setAttribute("aria-hidden", "true");
    const fill = node("span");
    fill.className = view.warn ? "ops-step-fill ops-step-warn" : "ops-step-fill ops-step-wait";
    fill.style.width = `${String(view.fillPct)}%`;
    track.append(fill);
    top.append(track);
    const label = node("span", view.label);
    label.className = "ops-step-label";
    wrap.append(top, label);
    return wrap;
  }
  const summary = node("span", view.summaryText);
  summary.className =
    view.failedStep !== null ? "ops-step-label ops-step-failed ops-clamp-2" : "ops-step-label";
  summary.title = view.summaryText;
  wrap.append(summary);
  return wrap;
}

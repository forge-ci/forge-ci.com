import { node } from "./git-ops-dom";
import type { HostLaneView, OrgLaneCapacityView, StepProgressView } from "./git-ops-view";
import styles from "./git-ops.module.css";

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
  chip.className = styles.opsLaneChip;
  chip.classList.toggle(styles.opsStale, lane.stale);
  chip.title = lane.tooltip;

  const primary = node("span");
  primary.className = styles.opsLanePrimary;

  const name = node("span", lane.lane);
  name.className = styles.opsLaneName;

  const tone: BarTone = lane.stale
    ? "ops-bar-stale"
    : lane.nearCapacity
      ? "ops-warning"
      : "ops-slots";
  const progress = renderProgressBar(lane.ariaLabel, lane.busy, lane.max, tone);

  const slots = node("span", lane.slotsLabel);
  slots.className = styles.opsLaneSlots;

  primary.append(name, progress, slots);
  chip.append(primary);

  if (lane.starting > 0 || lane.queued > 0) {
    const tags = node("span");
    tags.className = styles.opsLaneTags;
    if (lane.starting > 0) {
      const starting = node("span", `+${String(lane.starting)} starting`);
      starting.className = `${styles.opsLaneTag} ${styles.opsLaneStarting}`;
      tags.append(starting);
    }
    if (lane.queued > 0) {
      const queued = node("span", `${String(lane.queued)} queued`);
      queued.className = `${styles.opsLaneTag} ${styles.opsLaneQueued}`;
      tags.append(queued);
    }
    chip.append(tags);
  }

  return chip;
}

export function renderOrgLanePill(lane: OrgLaneCapacityView): HTMLElement {
  const pill = node("span");
  pill.className = styles.opsOrgLanePill;
  pill.classList.toggle(styles.opsStale, lane.stale);
  pill.title = lane.tooltip;

  const host = node("span", lane.shortHost);
  host.className = styles.opsOrgLaneHost;

  const tone: BarTone = lane.stale
    ? "ops-bar-stale"
    : lane.nearCapacity
      ? "ops-warning"
      : "ops-slots";
  const progress = renderProgressBar(lane.ariaLabel, lane.busy, lane.max, tone);
  const ratio = node("span", lane.ratioText);
  ratio.className = styles.opsOrgLaneRatio;

  pill.append(host, progress, ratio);

  if (lane.starting > 0) {
    const starting = node("span", `+${String(lane.starting)}`);
    starting.className = `${styles.opsLaneTag} ${styles.opsLaneStarting}`;
    pill.append(starting);
  }
  if (lane.stale) {
    const staleTag = node("span", "stale");
    staleTag.className = `${styles.opsLaneTag} ${styles.opsLaneStale}`;
    pill.append(staleTag);
  }
  if (lane.holdReason !== null) {
    const hold = node("span", lane.holdReason);
    hold.className = `${styles.opsLaneTag} ${styles.opsLaneQueued}`;
    pill.append(hold);
  }

  return pill;
}

export function renderStepProgressBar(view: StepProgressView): HTMLElement {
  const wrap = node("div");
  wrap.className = styles.opsStepCell;
  if (view.kind === "running") {
    const top = node("div");
    top.className = styles.opsStepTop;
    if (view.total > 0) {
      const track = node("span");
      track.className = styles.opsStepTrack;
      track.setAttribute("aria-hidden", "true");
      const fill = node("span");
      fill.className = styles.opsStepFill;
      fill.style.setProperty("--step-pct", `${String(view.fillPct)}%`);
      track.append(fill);
      top.append(track);
    }
    if (view.counterText !== null) {
      const counter = node("span", view.counterText);
      counter.className = styles.opsStepCounter;
      top.append(counter);
    }
    const label = node("span", view.stepText);
    label.className = `${styles.opsStepLabel} ${styles.opsClamp2}`;
    label.title =
      view.counterText !== null ? `${view.counterText} ${view.stepText}` : view.stepText;
    wrap.append(top, label);
    return wrap;
  }
  if (view.kind === "queued") {
    const top = node("div");
    top.className = styles.opsStepTop;
    const track = node("span");
    track.className = styles.opsStepTrack;
    track.setAttribute("aria-hidden", "true");
    const fill = node("span");
    fill.className = view.warn
      ? `${styles.opsStepFill} ${styles.opsStepWarn}`
      : `${styles.opsStepFill} ${styles.opsStepWait}`;
    fill.style.setProperty("--step-pct", `${String(view.fillPct)}%`);
    track.append(fill);
    top.append(track);
    const label = node("span", view.label);
    label.className = styles.opsStepLabel;
    wrap.append(top, label);
    return wrap;
  }
  const summary = node("span", view.summaryText);
  summary.className =
    view.failedStep !== null
      ? `${styles.opsStepLabel} ${styles.opsStepFailed} ${styles.opsClamp2}`
      : styles.opsStepLabel;
  summary.title = view.summaryText;
  wrap.append(summary);
  return wrap;
}

import { duration } from "../format";
import { renderLaneChip } from "../git-ops-chips";
import { node } from "../git-ops-dom";
import { buildHostGroupSummaryView, type HostLaneInput } from "../git-ops-view";
import styles from "../git-ops.module.css";

export function renderHostSummary(
  host: string,
  runningCount: number,
  hosts: readonly HostLaneInput[],
  filtered: boolean,
): HTMLButtonElement {
  const view = buildHostGroupSummaryView(host, runningCount, hosts);
  const heading = node("button");
  heading.type = "button";
  heading.className = styles.opsHostSummary;
  heading.dataset["groupKey"] = `host:${host}`;

  const topRow = node("span");
  topRow.className = styles.opsHostHeaderRow;
  const identity = node("span");
  identity.className = styles.opsHostIdentity;
  const chevron = node("span");
  chevron.className = styles.opsHostChevron;
  chevron.setAttribute("aria-hidden", "true");
  const name = node("strong", view.host);
  name.className = styles.opsHostName;
  const count = node("span", `${String(view.runningCount)} ${filtered ? "shown" : "running"}`);
  count.className = styles.opsHostCount;
  identity.append(chevron, name, count);

  if (view.holdReason !== null) {
    const hold = node("span", view.holdReason);
    hold.className = styles.opsHostHold;
    hold.title = `Dispatcher hold active: ${view.holdReason}`;
    identity.append(hold);
  }

  const meta = node("span");
  meta.className = styles.opsHostMeta;
  if (view.heartbeatAgeS !== null) {
    const hb = node("span");
    hb.className = styles.opsHeartbeat;
    hb.classList.toggle(styles.opsStale, view.heartbeatState === "stale");
    const dot = node("span");
    dot.className = styles.opsHeartbeatDot;
    dot.setAttribute("aria-hidden", "true");
    hb.append(
      dot,
      `heartbeat ${duration(view.heartbeatAgeS)}${view.heartbeatState === "stale" ? " (stale)" : ""}`,
    );
    meta.append(hb);
  } else if (view.isDell) {
    const unavailable = node("span", "Slots — · dispatcher unavailable");
    unavailable.className = `${styles.opsHeartbeat} ${styles.opsUnavailable}`;
    meta.append(unavailable);
  } else {
    const expandCue = node("span", "Expand to view jobs");
    expandCue.className = styles.opsExpandCue;
    meta.append(expandCue);
  }

  topRow.append(identity, meta);
  heading.append(topRow);
  if (view.lanes.length > 0) {
    const laneStrip = node("span");
    laneStrip.className = styles.opsLaneStrip;
    const stripLabel = node("span", "Org lanes");
    stripLabel.className = styles.opsLaneStripLabel;
    stripLabel.title =
      "Per-org Signal dispatcher concurrency limits on this host. Lane caps are independent ceilings on a shared host.";
    laneStrip.append(stripLabel, ...view.lanes.map(renderLaneChip));
    heading.append(laneStrip);
  }
  return heading;
}

export function renderHostGroup(
  heading: HTMLButtonElement,
  content: HTMLElement,
  open: boolean,
  onToggle: (open: boolean) => void,
): HTMLElement {
  const group = node("div");
  group.className = styles.opsHostGroup;
  content.hidden = !open;
  heading.setAttribute("aria-controls", content.id);
  heading.setAttribute("aria-expanded", String(open));
  heading.addEventListener("click", () => {
    const next = heading.getAttribute("aria-expanded") !== "true";
    heading.setAttribute("aria-expanded", String(next));
    const controlled = heading.nextElementSibling;
    if (controlled instanceof HTMLElement) controlled.hidden = !next;
    onToggle(next);
  });
  group.append(heading, content);
  return group;
}

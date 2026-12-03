import { node, qs } from "../git-ops-dom";
import styles from "../git-ops.module.css";
import type { JobsFeed } from "./schemas";
import { buildStatusNotices } from "./state";

export interface StaleBannerHandlers {
  readonly onFilterRepo?: (repo: string) => void;
}

function buildStaleRepoAlert(
  limited: readonly string[],
  totalRepos: number,
  wasOpen: boolean,
  handlers?: StaleBannerHandlers,
): HTMLElement {
  const alert = node("div");
  alert.className = styles.opsStaleBanner;
  alert.setAttribute("role", "status");

  const head = node("div");
  head.className = styles.opsStaleBannerHead;

  const icon = node("span", "▲");
  icon.className = styles.opsStaleBannerIcon;
  icon.setAttribute("aria-hidden", "true");

  const countText = `${String(limited.length)} of ${String(totalRepos)} repositories have stale or incomplete data.`;
  const copy = node("span", `${countText} Counts and wait ages may include outdated snapshots.`);
  copy.className = styles.opsStaleBannerText;

  head.append(icon, copy);
  alert.append(head);

  const disclosure = node("details");
  disclosure.className = styles.opsStaleBannerDetails;
  disclosure.open = wasOpen;
  const summary = node("summary", `Affected repositories (${String(limited.length)})`);
  summary.className = styles.opsStaleBannerToggle;
  const list = node("div");
  list.className = styles.opsStaleRepoList;

  for (const repo of [...limited].sort((a, b) => a.localeCompare(b))) {
    if (handlers?.onFilterRepo !== undefined) {
      const chip = node("button", repo);
      chip.type = "button";
      chip.className = styles.opsStaleRepoChip;
      chip.title = `Filter jobs to ${repo}`;
      chip.addEventListener("click", () => {
        handlers.onFilterRepo?.(repo);
      });
      list.append(chip);
    } else {
      const chip = node("span", repo);
      chip.className = styles.opsStaleRepoChip;
      list.append(chip);
    }
  }
  disclosure.append(summary, list);
  alert.append(disclosure);
  return alert;
}

export function renderStatusNoticesBanner(
  container: HTMLElement,
  data: JobsFeed,
  handlers?: StaleBannerHandlers,
): void {
  const notices = buildStatusNotices(data);
  const limited = data.limited_repositories;
  const nonRepoNotices = notices.filter(
    (msg) => !msg.includes("repositories have stale or incomplete data"),
  );

  if (limited.length === 0 && nonRepoNotices.length === 0) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }

  const wasOpen = qs(container, "details", HTMLDetailsElement)?.open ?? false;
  container.hidden = false;
  const fragment = document.createDocumentFragment();

  if (limited.length > 0) {
    fragment.append(buildStaleRepoAlert(limited, data.repositories.length, wasOpen, handlers));
  }
  if (nonRepoNotices.length > 0) {
    const extra = node("p", nonRepoNotices.join(" "));
    extra.className = styles.opsStatus;
    extra.setAttribute("role", "status");
    fragment.append(extra);
  }
  container.replaceChildren(fragment);
}

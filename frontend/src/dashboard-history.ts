export const DASHBOARD_TAB_IDS = [
  "utilization",
  "pressure",
  "devices",
  "git-ops",
  "attestations",
  "hosts",
] as const;

export type DashboardTabId = (typeof DASHBOARD_TAB_IDS)[number];
export type GitOpsViewSlug = "jobs" | "fleet" | "audit";

export interface DashboardRoute {
  readonly tab: DashboardTabId;
  readonly gitOpsView: GitOpsViewSlug;
  readonly params: URLSearchParams;
}

const TAB_TO_HASH: Readonly<Record<DashboardTabId, string>> = {
  utilization: "utilization",
  pressure: "pressure",
  devices: "devices",
  "git-ops": "gitops",
  attestations: "attestations",
  hosts: "hosts",
};

const HASH_TO_TAB: Readonly<Record<string, DashboardTabId>> = {
  utilization: "utilization",
  pressure: "pressure",
  devices: "devices",
  gitops: "git-ops",
  "git-ops": "git-ops",
  attestations: "attestations",
  hosts: "hosts",
};

const TAB_LABELS: Readonly<Record<DashboardTabId, string>> = {
  utilization: "Utilization",
  pressure: "Pressure",
  devices: "Block devices",
  "git-ops": "GitOps",
  attestations: "Attestations",
  hosts: "Hosts",
};

const GITOPS_VIEW_LABELS: Readonly<Record<GitOpsViewSlug, string>> = {
  jobs: "Jobs",
  fleet: "Fleet policy",
  audit: "Audit",
};

const LEGACY_GITOPS_KEYS = ["org", "repo", "host", "status", "ref", "q", "group", "view"] as const;
const MAX_HISTORY_ENTRIES = 50;

function isGitOpsView(value: string): value is GitOpsViewSlug {
  return value === "jobs" || value === "fleet" || value === "audit";
}

function parseParamsFromLegacySearch(search: string): {
  readonly hasLegacy: boolean;
  readonly view: GitOpsViewSlug;
  readonly params: URLSearchParams;
} {
  const raw = new URLSearchParams(search);
  let hasLegacy = false;
  let view: GitOpsViewSlug = "jobs";
  const params = new URLSearchParams();
  for (const key of LEGACY_GITOPS_KEYS) {
    const value = raw.get(key);
    if (value === null || value === "") continue;
    hasLegacy = true;
    if (key === "view") {
      if (isGitOpsView(value)) view = value;
    } else {
      params.set(key, value);
    }
  }
  return { hasLegacy, view, params };
}

export function parseDashboardRoute(urlHref: string): DashboardRoute {
  const url = new URL(urlHref);
  const rawHash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
  if (rawHash === "") {
    const legacy = parseParamsFromLegacySearch(url.search);
    if (legacy.hasLegacy) {
      return { tab: "git-ops", gitOpsView: legacy.view, params: legacy.params };
    }
    return { tab: "utilization", gitOpsView: "jobs", params: new URLSearchParams() };
  }
  const qIndex = rawHash.indexOf("?");
  const pathPart = (qIndex >= 0 ? rawHash.slice(0, qIndex) : rawHash).replace(/^\/+/, "");
  const queryPart = qIndex >= 0 ? rawHash.slice(qIndex + 1) : "";
  const [segment0 = "", segment1 = ""] = pathPart.split("/");
  const lower0 = segment0.toLowerCase();
  if (lower0 === "cpu") {
    const params = new URLSearchParams(queryPart);
    params.set("cpu", "timing");
    return { tab: "utilization", gitOpsView: "jobs", params };
  }
  const tab = HASH_TO_TAB[lower0] ?? "utilization";
  const params = new URLSearchParams(queryPart);
  const rawView = segment1.toLowerCase();
  const gitOpsView: GitOpsViewSlug = tab === "git-ops" && isGitOpsView(rawView) ? rawView : "jobs";
  return { tab, gitOpsView, params };
}

export function formatDashboardHash(route: DashboardRoute): string {
  const base = TAB_TO_HASH[route.tab];
  if (route.tab === "utilization") {
    return route.params.get("cpu") === "timing" ? `#${base}?cpu=timing` : `#${base}`;
  }
  if (route.tab !== "git-ops") return `#${base}`;
  const sub = route.gitOpsView === "jobs" ? "" : `/${route.gitOpsView}`;
  const query = route.gitOpsView === "jobs" ? route.params.toString() : "";
  return query === "" ? `#${base}${sub}` : `#${base}${sub}?${query}`;
}

export function describeDashboardHash(hash: string): string {
  const normalized = hash.startsWith("#") ? hash : `#${hash}`;
  const route = parseDashboardRoute(`https://forge-ci.local/${normalized}`);
  const tabLabel = TAB_LABELS[route.tab];
  if (route.tab === "utilization") {
    return route.params.get("cpu") === "timing" ? `${tabLabel} · CPU timing` : tabLabel;
  }
  if (route.tab !== "git-ops") return tabLabel;
  if (route.gitOpsView !== "jobs") return `${tabLabel} · ${GITOPS_VIEW_LABELS[route.gitOpsView]}`;
  const status = route.params.get("status");
  if (status !== null && status !== "" && status !== "active") {
    return `${tabLabel} · ${status.replaceAll("_", " ")}`;
  }
  const group = route.params.get("group");
  if (group === "org") return `${tabLabel} · By org`;
  return tabLabel;
}

export type NavigationDirection = "forward" | "back" | "none";

export interface HistoryChangeEvent {
  readonly route: DashboardRoute;
  readonly hash: string;
  readonly direction: NavigationDirection;
}

export type HistoryListener = (event: HistoryChangeEvent) => void;

let nextHistorySession = 1;

function makeHistoryState(
  session: number,
  index: number,
): {
  readonly forgeNavSession: number;
  readonly forgeNavIndex: number;
} {
  return { forgeNavSession: session, forgeNavIndex: index };
}

function readHistoryStateIndex(state: unknown, session: number): number | null {
  if (typeof state !== "object" || state === null) return null;
  const s: unknown = Reflect.get(state, "forgeNavSession");
  const i: unknown = Reflect.get(state, "forgeNavIndex");
  return s === session && typeof i === "number" ? i : null;
}

export class DashboardHistoryController {
  private readonly win: Window;
  private readonly session = nextHistorySession++;
  private readonly entries: string[] = [];
  private cursor = 0;
  private readonly listeners = new Set<HistoryListener>();
  private ignoringHashChange = false;
  private pendingNativeSteps = 0;
  private disposed = false;

  constructor(win: Window = window) {
    this.win = win;
    const initialRoute = parseDashboardRoute(this.win.location.href);
    const initialHash = formatDashboardHash(initialRoute);
    this.entries.push(initialHash);
    this.replaceWindowHash(initialHash, false);
    this.win.addEventListener("hashchange", this.handleHashChange);
    this.win.addEventListener("popstate", this.handleHashChange);
  }

  private replaceWindowHash(hash: string, clearLegacySearch: boolean): void {
    const url = new URL(this.win.location.href);
    if (clearLegacySearch) {
      for (const key of LEGACY_GITOPS_KEYS) url.searchParams.delete(key);
    }
    url.hash = hash;
    this.win.history.replaceState(makeHistoryState(this.session, this.cursor), "", url);
  }

  private pushWindowHash(hash: string, clearLegacySearch: boolean): void {
    const url = new URL(this.win.location.href);
    if (clearLegacySearch) {
      for (const key of LEGACY_GITOPS_KEYS) url.searchParams.delete(key);
    }
    url.hash = hash;
    this.ignoringHashChange = true;
    try {
      this.win.history.pushState(makeHistoryState(this.session, this.cursor), "", url);
    } finally {
      this.ignoringHashChange = false;
    }
  }

  private readonly handleHashChange = (): void => {
    if (this.disposed || this.ignoringHashChange) return;
    const stateIdx = readHistoryStateIndex(this.win.history.state, this.session);
    if (this.pendingNativeSteps > 0 && stateIdx === this.cursor) {
      this.pendingNativeSteps -= 1;
      return;
    }
    const route = parseDashboardRoute(this.win.location.href);
    const nextHash = formatDashboardHash(route);
    if (nextHash === this.entries[this.cursor]) return;

    let direction: NavigationDirection = "forward";
    if (stateIdx !== null && stateIdx >= 0 && stateIdx < this.entries.length) {
      direction = stateIdx < this.cursor ? "back" : "forward";
      this.cursor = stateIdx;
    } else if (this.cursor > 0 && this.entries[this.cursor - 1] === nextHash) {
      this.cursor -= 1;
      direction = "back";
    } else if (
      this.cursor < this.entries.length - 1 &&
      this.entries[this.cursor + 1] === nextHash
    ) {
      this.cursor += 1;
      direction = "forward";
    } else {
      this.recordEntry(nextHash);
    }
    if (this.win.location.hash !== nextHash) {
      this.replaceWindowHash(nextHash, false);
    }
    this.emit({ route, hash: nextHash, direction });
  };

  private recordEntry(hash: string): void {
    if (this.cursor < this.entries.length - 1) {
      this.entries.splice(this.cursor + 1);
    }
    this.entries.push(hash);
    if (this.entries.length > MAX_HISTORY_ENTRIES) {
      this.entries.shift();
    }
    this.cursor = this.entries.length - 1;
  }

  private emit(event: HistoryChangeEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  currentHash(): string {
    return this.entries[this.cursor] ?? "#utilization";
  }

  currentRoute(): DashboardRoute {
    return parseDashboardRoute(this.win.location.href);
  }

  canGoBack(): boolean {
    return this.cursor > 0;
  }

  canGoForward(): boolean {
    return this.cursor < this.entries.length - 1;
  }

  backDestination(): string | null {
    const prev = this.cursor > 0 ? this.entries[this.cursor - 1] : undefined;
    return prev === undefined ? null : describeDashboardHash(prev);
  }

  forwardDestination(): string | null {
    const next = this.cursor < this.entries.length - 1 ? this.entries[this.cursor + 1] : undefined;
    return next === undefined ? null : describeDashboardHash(next);
  }

  navigate(route: DashboardRoute, mode: "push" | "replace" = "push"): void {
    if (this.disposed) return;
    const nextHash = formatDashboardHash(route);
    const current = this.entries[this.cursor];
    if (nextHash === current) {
      if (this.win.location.hash !== nextHash) this.replaceWindowHash(nextHash, true);
      return;
    }
    if (mode === "replace") {
      this.entries[this.cursor] = nextHash;
      this.replaceWindowHash(nextHash, true);
      this.emit({ route, hash: nextHash, direction: "none" });
      return;
    }
    this.recordEntry(nextHash);
    this.pushWindowHash(nextHash, true);
    this.emit({ route, hash: nextHash, direction: "forward" });
  }

  private stepHistory(delta: -1 | 1): boolean {
    const targetCursor = this.cursor + delta;
    if (targetCursor < 0 || targetCursor >= this.entries.length || this.disposed) return false;
    const prevStateIdx = readHistoryStateIndex(this.win.history.state, this.session);
    const prevCursor = this.cursor;
    this.cursor = targetCursor;
    const targetHash = this.currentHash();
    const targetUrl = new URL(this.win.location.href);
    targetUrl.hash = targetHash;
    const targetRoute = parseDashboardRoute(targetUrl.href);
    if (prevStateIdx === prevCursor) {
      this.pendingNativeSteps += 1;
      if (delta < 0) this.win.history.back();
      else this.win.history.forward();
    } else {
      this.replaceWindowHash(targetHash, true);
    }
    this.emit({
      route: targetRoute,
      hash: targetHash,
      direction: delta < 0 ? "back" : "forward",
    });
    return true;
  }

  goBack(): boolean {
    return this.stepHistory(-1);
  }

  goForward(): boolean {
    return this.stepHistory(1);
  }

  subscribe(listener: HistoryListener): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.win.removeEventListener("hashchange", this.handleHashChange);
    this.win.removeEventListener("popstate", this.handleHashChange);
    this.listeners.clear();
  }
}

export function renderHistoryControls(controller: DashboardHistoryController): {
  readonly element: HTMLElement;
  readonly dispose: () => void;
} {
  const wrap = document.createElement("div");
  wrap.className = "dashboard-history-nav";
  wrap.setAttribute("role", "group");
  wrap.setAttribute("aria-label", "View history");

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "dashboard-history-btn";
  backBtn.textContent = "←";
  backBtn.dataset["historyAction"] = "back";

  const forwardBtn = document.createElement("button");
  forwardBtn.type = "button";
  forwardBtn.className = "dashboard-history-btn";
  forwardBtn.textContent = "→";
  forwardBtn.dataset["historyAction"] = "forward";

  const sync = (): void => {
    const backDest = controller.backDestination();
    const fwdDest = controller.forwardDestination();
    backBtn.disabled = !controller.canGoBack();
    forwardBtn.disabled = !controller.canGoForward();
    backBtn.title = backDest === null ? "No previous view" : `Back to ${backDest}`;
    forwardBtn.title = fwdDest === null ? "No next view" : `Forward to ${fwdDest}`;
    backBtn.setAttribute("aria-label", backBtn.title);
    forwardBtn.setAttribute("aria-label", forwardBtn.title);
  };

  backBtn.addEventListener("click", () => {
    controller.goBack();
  });
  forwardBtn.addEventListener("click", () => {
    controller.goForward();
  });
  const unsub = controller.subscribe(sync);
  sync();
  wrap.append(backBtn, forwardBtn);
  return { element: wrap, dispose: unsub };
}

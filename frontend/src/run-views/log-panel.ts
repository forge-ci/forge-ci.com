import { element } from "./views";

const rowHeight = 22;
const maxScrollHeight = 8_000_000;
const searchBatch = 50_000;

export function logPanel(
  parent: HTMLElement,
  title: string,
  empty: string,
): (text: string) => void {
  const heading = element("h2", title);
  heading.id = title.toLowerCase().replaceAll(" ", "-");
  const search = element("input");
  search.type = "search";
  search.id = `${heading.id}-search`;
  const label = element("label", `Search ${title.toLowerCase()}`);
  label.htmlFor = search.id;
  const controls = element("div");
  controls.className = "log-search";
  controls.setAttribute("role", "group");
  controls.setAttribute("aria-label", `Search ${title.toLowerCase()}`);
  const previous = element("button", "Previous match");
  const next = element("button", "Next match");
  const status = element("span");
  status.setAttribute("role", "status");
  controls.append(label, search, previous, next, status);

  const viewport = element("div");
  viewport.className = "log-viewport";
  viewport.tabIndex = 0;
  viewport.setAttribute("role", "region");
  viewport.setAttribute("aria-labelledby", heading.id);
  const track = element("div");
  track.className = "log-track";
  const rows = element("div");
  rows.className = "log-rows";
  track.append(rows);
  viewport.append(track);
  parent.append(heading, controls, viewport);

  const lines: string[] = [];
  let partial = "";
  let following = true;
  let renderedCount = 0;
  let frame = 0;
  let query = "";
  let scanned = 0;
  let matches: number[] = [];
  let selected = -1;
  let scanTimer: number | undefined;

  const count = (): number => lines.length + Number(partial !== "");
  const lineAt = (index: number): string => lines[index] ?? partial;
  const logicalRange = (): number => Math.max(0, renderedCount * rowHeight - viewport.clientHeight);
  const physicalRange = (): number => Math.max(0, track.offsetHeight - viewport.clientHeight);
  const logicalTop = (): number => (viewport.scrollTop / (physicalRange() || 1)) * logicalRange();

  function draw(): void {
    frame = 0;
    const previousTop = logicalTop();
    const resized = renderedCount !== count();
    renderedCount = count();
    track.style.height = `${String(Math.min(maxScrollHeight, count() * rowHeight))}px`;
    if (following && resized) viewport.scrollTop = physicalRange();
    else if (resized) scrollTo(previousTop);
    const top = logicalTop();
    const first = Math.floor(top / rowHeight);
    const visible = Math.ceil(viewport.clientHeight / rowHeight) + 1;
    const output = document.createDocumentFragment();
    for (let i = first; i < Math.min(count(), first + visible); i++) {
      const row = element("div", `${String(i + 1)} ${lineAt(i)}`);
      if (matches[selected] === i) row.className = "log-match";
      output.append(row);
    }
    rows.style.top = `${String(viewport.scrollTop - (top % rowHeight))}px`;
    if (!count()) output.append(element("div", empty));
    rows.replaceChildren(output);
  }

  function scheduleDraw(): void {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  function updateStatus(): void {
    previous.disabled = matches.length < 2 || scanTimer !== undefined;
    next.disabled = previous.disabled;
    status.textContent = !query
      ? ""
      : scanTimer !== undefined
        ? "Searching…"
        : selected < 0
          ? "No matches"
          : `Match ${String(selected + 1)} of ${String(matches.length)}`;
  }

  // A scaled scrollbar keeps the track below browser layout height limits.
  function scrollTo(top: number): void {
    viewport.scrollTo({
      top: (top * physicalRange()) / (logicalRange() || 1),
      behavior: "instant",
    });
  }

  function jump(index: number): void {
    const line = matches[index];
    if (line === undefined) return;
    selected = index;
    following = false;
    scrollTo((line + 0.5) * rowHeight - viewport.clientHeight / 2);
    updateStatus();
    scheduleDraw();
  }

  function scan(): void {
    const end = Math.min(scanned + searchBatch, count());
    for (; scanned < end; scanned++) {
      if (lineAt(scanned).toLowerCase().includes(query)) matches.push(scanned);
    }
    if (scanned < count()) {
      scanTimer = window.setTimeout(scan, 0);
      return;
    }
    scanTimer = undefined;
    if (selected < 0 && matches.length) jump(0);
    updateStatus();
  }

  function scheduleScan(): void {
    if (query && scanTimer === undefined) scanTimer = window.setTimeout(scan, 0);
    updateStatus();
  }

  search.addEventListener("input", () => {
    window.clearTimeout(scanTimer);
    scanTimer = undefined;
    query = search.value.toLowerCase();
    scanned = 0;
    matches = [];
    selected = -1;
    scheduleScan();
    scheduleDraw();
  });
  previous.addEventListener("click", () => {
    jump((selected - 1 + matches.length) % matches.length);
  });
  next.addEventListener("click", () => {
    jump((selected + 1) % matches.length);
  });
  viewport.addEventListener("scroll", () => {
    following = physicalRange() - viewport.scrollTop < 2;
    scheduleDraw();
  });
  scheduleDraw();
  updateStatus();

  return (text) => {
    if (!text) return;
    if (partial && scanned > lines.length) {
      scanned = lines.length;
      if (matches.at(-1) === scanned) matches.pop();
      if (selected >= matches.length) selected = -1;
    }
    const batch = (partial + text).split("\n");
    partial = batch.pop() ?? "";
    for (const line of batch) lines.push(line.replace(/\r$/, ""));
    scheduleDraw();
    scheduleScan();
  };
}

import { formatArtifactBytes } from "../artifacts";

export interface ArtifactTransfer {
  readonly mode: string;
  readonly key?: string | undefined;
  readonly handoff_ms?: number | undefined;
  readonly bytes?: number | undefined;
  readonly sha256_ok?: boolean | undefined;
  readonly action?: string | undefined;
  readonly status?: string | undefined;
}

const MARKER = "[forge-artifact]";
const KV_RE = /([a-zA-Z0-9_]+)=(?:"([^"]*)"|(\S+))/g;

export function parseArtifactTransferLine(line: string): ArtifactTransfer | null {
  const idx = line.indexOf(MARKER);
  if (idx < 0) return null;
  const tail = line.slice(idx + MARKER.length).trim();
  if (!tail) return null;
  const fields = new Map<string, string>();
  for (const match of tail.matchAll(KV_RE)) {
    const name = match[1];
    const value = match[2] ?? match[3];
    if (name !== undefined && value !== undefined) {
      fields.set(name, value);
    }
  }
  const mode = fields.get("mode");
  if (mode === undefined || mode.length === 0) return null;
  const key = fields.get("key");
  const handoffRaw = fields.get("handoff_ms");
  const handoffNum = handoffRaw !== undefined ? Number(handoffRaw) : Number.NaN;
  const bytesRaw = fields.get("bytes") ?? fields.get("size_bytes");
  const bytesNum = bytesRaw !== undefined && /^\d+$/.test(bytesRaw) ? Number(bytesRaw) : Number.NaN;
  const shaRaw = fields.get("sha256_ok")?.toLowerCase();
  const sha256Ok = shaRaw === "true" ? true : shaRaw === "false" ? false : undefined;
  const action = fields.get("action");
  const status = fields.get("status");
  return {
    mode,
    ...(key !== undefined && key.length > 0 ? { key } : {}),
    ...(Number.isFinite(handoffNum) && handoffNum >= 0 ? { handoff_ms: handoffNum } : {}),
    ...(Number.isSafeInteger(bytesNum) && bytesNum >= 0 ? { bytes: bytesNum } : {}),
    ...(sha256Ok !== undefined ? { sha256_ok: sha256Ok } : {}),
    ...(action !== undefined && action.length > 0 ? { action } : {}),
    ...(status !== undefined && status.length > 0 ? { status } : {}),
  };
}

export function artifactTransferKey(transfer: ArtifactTransfer): string {
  return [
    transfer.mode,
    transfer.key ?? "",
    transfer.handoff_ms ?? "",
    transfer.bytes ?? "",
    transfer.sha256_ok ?? "",
    transfer.action ?? "",
  ].join("|");
}

interface ModeMeta {
  readonly className: string;
  readonly description: string;
}

const MODE_META: ReadonlyMap<string, ModeMeta> = new Map([
  [
    "local-lan",
    {
      className: "artifact-chip artifact-chip-lan",
      description: "Local NVMe LAN cache hit",
    },
  ],
  [
    "peer-lan",
    {
      className: "artifact-chip artifact-chip-peer",
      description: "Cross-host LAN peer cache hit",
    },
  ],
  [
    "direct-r2",
    {
      className: "artifact-chip artifact-chip-direct-r2",
      description: "Direct-to-R2 upload bypass (no relay spool)",
    },
  ],
  [
    "stream-spool",
    {
      className: "artifact-chip artifact-chip-stream",
      description: "Cut-through relay spool stream",
    },
  ],
  [
    "redirect-r2",
    {
      className: "artifact-chip artifact-chip-r2",
      description: "Cloudflare R2 presigned redirect",
    },
  ],
  [
    "fallback",
    {
      className: "artifact-chip artifact-chip-fallback",
      description: "Fallback artifact transfer",
    },
  ],
]);

function modeClass(mode: string): string {
  return MODE_META.get(mode)?.className ?? "artifact-chip";
}

function modeTooltip(transfer: ArtifactTransfer): string {
  const description = MODE_META.get(transfer.mode)?.description;
  const modeSummary =
    description !== undefined ? `${transfer.mode} — ${description}` : transfer.mode;
  if (transfer.key !== undefined && transfer.key.length > 0) {
    return `Artifact ${transfer.key} (${modeSummary})`;
  }
  return `Artifact transfer (${modeSummary})`;
}

function formatHandoff(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Number.isInteger(ms) ? String(ms) : ms.toFixed(1)} ms`;
}

export function renderArtifactTransferChip(transfer: ArtifactTransfer): HTMLElement {
  const chip = document.createElement("span");
  chip.className = modeClass(transfer.mode);
  const parts: string[] = [transfer.mode];
  if (transfer.key !== undefined && transfer.key.length > 0) {
    parts.push(transfer.key);
  }
  if (transfer.handoff_ms !== undefined) {
    parts.push(formatHandoff(transfer.handoff_ms));
  }
  if (transfer.bytes !== undefined) {
    parts.push(formatArtifactBytes(transfer.bytes));
  }
  if (transfer.sha256_ok === false) {
    parts.push("sha256 mismatch");
    chip.classList.add("artifact-chip-warn");
  }
  chip.textContent = parts.join(" · ");
  chip.title = modeTooltip(transfer);
  return chip;
}

export function renderArtifactTransfers(
  container: HTMLElement,
  transfers: readonly ArtifactTransfer[],
): void {
  if (transfers.length === 0) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.hidden = false;
  const label = document.createElement("span");
  label.className = "artifact-transfers-label";
  label.textContent = "Artifacts";
  container.replaceChildren(label, ...transfers.map(renderArtifactTransferChip));
}

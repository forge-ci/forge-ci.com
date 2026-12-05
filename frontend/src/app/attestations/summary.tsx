// Top of the Attestations tab: heading, health verdict and the headline cards.
import type { ReactElement } from "react";

import type { SystemHealthVerdict } from "../../attestation-model";
import { cn } from "../cn";
import { CARD_BASE, H2_ROW, SMALL_BUTTON, STAT } from "../ui/dashboard";
import type { KpiSpec, ViewFilter } from "./summary-model";

export function SummaryHeader(props: {
  readonly reporting: number;
  readonly workers: number;
  /** True while the 24h statistics are being fetched. */
  readonly loading: boolean;
  readonly onRefresh: () => void;
}): ReactElement {
  return (
    <>
      <div>
        <h2 className={`${H2_ROW} text-[length:clamp(24px,3.2vw,34px)] leading-[1.1]`}>
          Attestations
        </h2>
        <p className="mx-0 mt-1 mb-0 text-[13px] text-ink-secondary">
          {props.workers > 0
            ? `Live paired-worker & remote-gate telemetry (${String(props.reporting)}/${String(props.workers)} reporting) paired with authoritative 24h Signal statistics.`
            : "Paired-worker & remote-gate pipeline diagnostics paired with 24h Signal statistics."}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          className={SMALL_BUTTON}
          disabled={props.loading}
          onClick={props.onRefresh}
        >
          Refresh 24h stats
        </button>
      </div>
    </>
  );
}

const VERDICT_ICONS = { nominal: "●", warn: "▲", degraded: "✕" } as const;
const VERDICT_BOX = {
  nominal: "border-line border-l-good bg-[color-mix(in_srgb,var(--good)_6%,var(--surface-1))]",
  warn: "border-[color-mix(in_srgb,var(--warning)_45%,var(--border))] border-l-warning bg-[color-mix(in_srgb,var(--warning)_10%,var(--surface-1))]",
  degraded:
    "border-[color-mix(in_srgb,var(--danger)_50%,var(--border))] border-l-danger bg-[color-mix(in_srgb,var(--danger)_10%,var(--surface-1))]",
} as const;
const VERDICT_ICON_COLOR = {
  nominal: "text-good-ink",
  warn: "text-warning",
  degraded: "text-danger",
} as const;
const FINDING = {
  degraded:
    "border-[color-mix(in_srgb,var(--danger)_55%,var(--border))] font-semibold text-danger-ink",
  warn: "border-[color-mix(in_srgb,var(--warning)_55%,var(--border))] text-warning-ink",
  info: "border-line text-ink-secondary",
} as const;

export function VerdictBanner({
  verdict,
}: {
  readonly verdict: SystemHealthVerdict;
}): ReactElement {
  return (
    <div
      className={`flex flex-col gap-1.5 rounded-lg border border-l-4 px-3.5 py-2.5 ${VERDICT_BOX[verdict.level]}`}
      role="status"
      data-attest="verdict"
      data-level={verdict.level}
    >
      <div className="flex flex-nowrap items-start gap-2">
        <span
          className={`flex-none text-[12px] leading-[1.45] ${VERDICT_ICON_COLOR[verdict.level]}`}
          data-attest="verdict-icon"
        >
          {VERDICT_ICONS[verdict.level]}
        </span>
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <strong className="text-[13px] font-bold">{verdict.title}</strong>
          <span className="text-[12.5px] text-ink-secondary">{verdict.summary}</span>
        </div>
      </div>
      {verdict.findings.length > 0 && (
        <ul className="mx-0 mt-0.5 mb-0 flex list-none flex-wrap gap-1.5 p-0">
          {verdict.findings.map((finding) => (
            <li
              key={finding.text}
              className={`rounded-full border bg-surface px-2 py-0.5 text-[12px] tabular-nums ${FINDING[finding.severity]}`}
              data-attest="finding"
            >
              {finding.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function KpiCard(props: {
  readonly spec: KpiSpec;
  readonly view: ViewFilter;
  readonly onToggleView: (view: ViewFilter) => void;
}): ReactElement {
  const { spec } = props;
  const className = cn(
    CARD_BASE,
    STAT,
    "px-3.5 py-2.5 text-left font-[family-name:inherit] text-[length:inherit] leading-[inherit] text-inherit",
    spec.tone === "danger" && "border-[color-mix(in_srgb,var(--danger)_45%,var(--border))]",
    spec.tone === "warn" && "border-[color-mix(in_srgb,var(--warning)_55%,var(--border))]",
  );
  const plainBorder = spec.tone === "danger" || spec.tone === "warn" ? "" : "border-line";
  const body = (
    <>
      <span className="text-[12px] text-ink-secondary">{spec.label}</span>
      <strong
        className={cn(
          "text-[24px] leading-[1.15] font-[650] whitespace-nowrap tabular-nums",
          spec.tone === "danger" && "text-danger-ink",
          spec.tone === "warn" && "text-warning-ink",
        )}
      >
        {spec.value}
      </strong>
      <small className="text-[11.5px] text-ink-secondary tabular-nums">{spec.caption}</small>
    </>
  );
  const target = spec.filterView;
  if (target === undefined) {
    return (
      <div className={`${className} cursor-default ${plainBorder}`} data-ui="stat">
        {body}
      </div>
    );
  }
  return (
    <button
      type="button"
      className={`${className} ${plainBorder} cursor-pointer [transition:border-color_0.12s_ease] hover:border-series-1 aria-pressed:border-series-1 aria-pressed:[box-shadow:inset_0_0_0_1px_var(--series-1)]`}
      data-ui="stat"
      aria-pressed={props.view === target}
      onClick={() => {
        props.onToggleView(target);
      }}
    >
      {body}
    </button>
  );
}

/** A card with a view filters the tables to it; pressing it again shows all. */
export function KpiCards(props: {
  readonly specs: readonly KpiSpec[];
  readonly view: ViewFilter;
  readonly onToggleView: (view: ViewFilter) => void;
}): ReactElement {
  return (
    <>
      {props.specs.map((spec) => (
        <KpiCard key={spec.label} spec={spec} view={props.view} onToggleView={props.onToggleView} />
      ))}
    </>
  );
}

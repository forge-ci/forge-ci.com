// Power Profile Quick-Switch card inside the Operator console's Policy section.
// Reads host power settings & circuit budgets from the loaded `fleet.yaml` buffer,
// patches the YAML cleanly when an operator selects a preset, and flows through the
// existing schema-validated diff + draft PR workflow.
import type { ReactElement } from "react";

import { watts } from "../../format";
import { cn } from "../cn";
import { powerProfileLabel } from "../hosts/telemetry-model";
import { Button, H3, P, Table, Td, Th } from "../ui/document";
import {
  applyHostPowerPreset,
  parseFleetPowerPolicy,
  POWER_PRESETS,
  type PolicyCircuit,
  type PolicyHostPower,
  type PowerPreset,
} from "./power-policy";

export interface PowerQuickSwitchProps {
  readonly source: string;
  readonly disabled: boolean;
  readonly onUpdateSource: (nextSource: string) => void;
}

function CircuitSummary({
  circuits,
}: {
  readonly circuits: readonly PolicyCircuit[];
}): ReactElement {
  return (
    <div
      className="mb-3 flex flex-wrap gap-3 text-[13px] tabular-nums"
      data-ui="power-circuit-summary"
    >
      {circuits.map((circuit) => {
        const pctUsed =
          circuit.maxContinuousWatts !== null && circuit.maxContinuousWatts > 0
            ? Math.round((100 * circuit.combinedChassisCapWatts) / circuit.maxContinuousWatts)
            : null;
        return (
          <div
            key={circuit.name}
            className={cn(
              "rounded-[3px] border px-3 py-1.5",
              circuit.overBudget
                ? "border-slate-err text-slate-err"
                : "border-slate-border text-slate-ink",
            )}
          >
            <span className="font-semibold">{circuit.name}</span>
            {`: ${watts(circuit.combinedChassisCapWatts)}`}
            {circuit.maxContinuousWatts !== null && (
              <>
                {` / ${watts(circuit.maxContinuousWatts)} continuous`}
                {pctUsed !== null && (
                  <span
                    className={cn(
                      "ml-1.5",
                      circuit.overBudget ? "font-semibold text-slate-err" : "text-slate-ok-ink",
                    )}
                  >
                    {circuit.overBudget
                      ? `(${String(pctUsed)}% · over budget)`
                      : `(${String(pctUsed)}% · ${String(100 - pctUsed)}% headroom)`}
                  </span>
                )}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

function HostPowerRow(props: {
  readonly host: PolicyHostPower;
  readonly disabled: boolean;
  readonly onSelect: (hostName: string, preset: PowerPreset) => void;
}): ReactElement {
  const { host, disabled, onSelect } = props;
  return (
    <tr data-power-host={host.name}>
      <Td className="font-semibold">{host.name}</Td>
      <Td>{host.profile === null ? "—" : powerProfileLabel(host.profile)}</Td>
      <Td>{host.raplPkgWatts === null ? "—" : `${watts(host.raplPkgWatts)}/pkg`}</Td>
      <Td>{host.chassisPowerCapWatts === null ? "—" : watts(host.chassisPowerCapWatts)}</Td>
      <Td>
        <div className="flex flex-wrap gap-1.5">
          {POWER_PRESETS.map((preset) => {
            const active =
              host.profile === preset.profile && host.raplPkgWatts === preset.raplPkgWatts;
            return (
              <Button
                key={preset.id}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                data-power-preset={preset.id}
                className={cn(
                  "my-0 inline-block px-2 py-1 text-[12px]",
                  active && "border-slate-accent bg-slate-match font-semibold",
                )}
                onClick={() => {
                  onSelect(host.name, preset);
                }}
              >
                {preset.label}
              </Button>
            );
          })}
        </div>
      </Td>
    </tr>
  );
}

export function PowerQuickSwitch({
  source,
  disabled,
  onUpdateSource,
}: PowerQuickSwitchProps): ReactElement | null {
  const parsed = parseFleetPowerPolicy(source);
  if (parsed.hosts.length === 0) return null;

  const applyPreset = (hostName: string, preset: PowerPreset): void => {
    const next = applyHostPowerPreset(source, hostName, preset);
    if (next !== source) onUpdateSource(next);
  };

  return (
    <div
      className="my-4 rounded-[3px] border border-slate-border bg-slate-surface p-4"
      data-ui="power-quick-switch"
    >
      <H3 className="mt-0 mb-1">Power profile quick-switch</H3>
      <P className="mt-0 mb-3 text-[13px] text-slate-muted">
        Select a preset per host to patch <code className="font-code">policy/fleet.yaml</code> in
        the editor below, then run <strong>Validate and preview diff</strong> to open a draft PR.
      </P>
      {parsed.circuits.length > 0 && <CircuitSummary circuits={parsed.circuits} />}
      <div className="overflow-x-auto">
        <Table className="my-0 w-full text-[13px] tabular-nums">
          <thead>
            <tr>
              <Th>Host</Th>
              <Th>Profile</Th>
              <Th>RAPL pkg</Th>
              <Th>Chassis cap</Th>
              <Th>Quick-switch</Th>
            </tr>
          </thead>
          <tbody>
            {parsed.hosts.map((host) => (
              <HostPowerRow
                key={host.name}
                host={host}
                disabled={disabled}
                onSelect={applyPreset}
              />
            ))}
          </tbody>
        </Table>
      </div>
    </div>
  );
}

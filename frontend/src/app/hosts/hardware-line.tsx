import type { ReactElement } from "react";

import { hardwareDetail, hardwareSummary, type Hardware } from "../../hardware";
import { HARDWARE, HARDWARE_MISSING } from "../ui/dashboard";

/** One-line machine summary; the full model strings and disk roles show on hover. */
export function HardwareLine({
  hardware,
}: {
  readonly hardware: Hardware | undefined;
}): ReactElement {
  if (hardware === undefined) {
    return (
      <p className={HARDWARE_MISSING} data-ui="hardware" data-missing="">
        Hardware not reported yet
      </p>
    );
  }
  return (
    <p className={HARDWARE} data-ui="hardware" title={hardwareDetail(hardware).join("\n")}>
      {hardwareSummary(hardware)}
    </p>
  );
}

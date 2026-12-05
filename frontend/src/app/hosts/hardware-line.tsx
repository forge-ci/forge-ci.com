import type { ReactElement } from "react";

import { hardwareDetail, hardwareSummary, type Hardware } from "../../hardware";

/** One-line machine summary; the full model strings and disk roles show on hover. */
export function HardwareLine({
  hardware,
}: {
  readonly hardware: Hardware | undefined;
}): ReactElement {
  if (hardware === undefined) {
    return <p className="host-hw host-hw-missing">Hardware not reported yet</p>;
  }
  return (
    <p className="host-hw" title={hardwareDetail(hardware).join("\n")}>
      {hardwareSummary(hardware)}
    </p>
  );
}

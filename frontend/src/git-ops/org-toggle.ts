import { orgKey } from "./org-key";
import type { OrgSubgroupToggle } from "../git-ops-rows";
import type { ActivityRenderContext } from "./running-table";

export function orgToggle(
  ctx: ActivityRenderContext,
  host: string,
  syncBulkLabel: () => void,
): OrgSubgroupToggle {
  return {
    isOpen: (org): boolean => ctx.state.opened.has(orgKey(host, org)),
    onToggle: (org, open): void => {
      const k = orgKey(host, org);
      if (open) {
        ctx.state.collapsed.delete(k);
        ctx.state.opened.add(k);
      } else {
        ctx.state.opened.delete(k);
        ctx.state.collapsed.add(k);
      }
      syncBulkLabel();
    },
  };
}

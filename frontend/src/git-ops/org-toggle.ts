import { scopeKey } from "./org-key";
import type { ScopeToggle } from "./host-scope-table";
import type { ActivityRenderContext } from "./running-table";

export function orgToggle(
  ctx: ActivityRenderContext,
  host: string,
  syncBulkLabel: () => void,
): ScopeToggle {
  return {
    isOpen: (scope): boolean => ctx.state.opened.has(scopeKey(host, scope)),
    onToggle: (scope, open): void => {
      const k = scopeKey(host, scope);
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

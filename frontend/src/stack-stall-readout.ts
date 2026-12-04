import { stackStallCategories, type Diagnostics } from "./api";

export function stackStallReadout(stalls: NonNullable<Diagnostics["stackStalls"]>): string[] {
  const labels = {
    fsync: "fsync",
    direct_io: "O_DIRECT",
    writeback: "writeback",
    journal: "journal",
    other: "other",
  };
  const breakdown = (categories: typeof stalls.categories): string =>
    stackStallCategories
      .filter((key) => (categories[key] ?? 0) > 0)
      .map((key) => `${labels[key]} ${String(categories[key])}`)
      .join(" · ") || "0";
  return [
    `Attribution source · ${stalls.source}`,
    `Sampled D-state switch-outs per 5 s · ${breakdown(stalls.categories)}`,
    ...stalls.cgroups.map(
      (group) => `${group.name || `Cgroup ${group.id}`} · ${breakdown(group.categories)}`,
    ),
  ];
}

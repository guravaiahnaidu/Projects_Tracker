/**
 * Summary cards on the Projects tab: the total and the per-status counts of one category's projects.
 *
 * Counted from the project records as loaded from the server, so the cards always match the data: a status appears
 * only while at least one project has it, and disappears when its last project moves to another status. Statuses are
 * listed in `order` (the usual status order); one not in it (added on the server later) comes after, by name.
 */
export interface PhaseSummary {
  total: number;
  statuses: { phase: string; count: number }[];
}

export function phaseSummary(list: readonly { phase: string }[], order: readonly string[]): PhaseSummary {
  const counts = new Map<string, number>();
  for (const p of list) counts.set(p.phase, (counts.get(p.phase) ?? 0) + 1);
  const rank = (phase: string) => {
    const i = order.indexOf(phase);
    return i < 0 ? order.length : i;
  };
  const statuses = [...counts.keys()]
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((phase) => ({ phase, count: counts.get(phase) ?? 0 }));
  return { total: list.length, statuses };
}

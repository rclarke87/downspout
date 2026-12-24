import type { Checkin, Plan } from "../shared/model.ts";
import type { Store } from "./db.ts";

const csvCell = (v: unknown): string => {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // spreadsheet formula injection guard
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** One row per check-in; a column per bucket and per debt in the current plan, plus any id only history knows about. */
export function exportCsv(checkins: Checkin[], plan: Plan | null): string {
  const bucketIds: string[] = [], debtIds: string[] = [];
  const names = new Map<string, string>();
  for (const bk of plan?.buckets ?? []) { bucketIds.push(bk.id); names.set("b:" + bk.id, bk.name); }
  for (const d of plan?.debts ?? []) { debtIds.push(d.id); names.set("d:" + d.id, d.name); }
  for (const c of checkins) {
    for (const k of Object.keys(c.after.balances)) if (!bucketIds.includes(k)) bucketIds.push(k);
    for (const k of Object.keys(c.after.debts)) if (!debtIds.includes(k)) debtIds.push(k);
  }
  const floatIds = new Set((plan?.buckets ?? []).filter((x) => x.kind === "float").map((x) => x.id));
  const head = ["month", "status", "net_worth", "moved", ...bucketIds.map((k) => names.get("b:" + k) ?? k), ...debtIds.map((k) => (names.get("d:" + k) ?? k) + " (debt)"), "market_move", "spent", "note"];
  const rows = checkins.map((c) => [
    c.month, c.done ? "done" : "draft", c.nw,
    Object.entries(c.alloc).filter(([k]) => !floatIds.has(k)).reduce((t, [, v]) => t + v, 0),
    ...bucketIds.map((k) => (floatIds.has(k) ? Math.max(0, (c.after.balances[k] ?? 0) - c.after.due) : c.after.balances[k] ?? "")),
    ...debtIds.map((k) => c.after.debts[k] ?? ""),
    c.market, c.in.spent ?? "", c.note,
  ]);
  return [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\n") + "\n";
}

/** The backup file: the plan and every check-in, never the sign-in details. Settings can restore it. */
export const backupJson = (store: Store): string =>
  JSON.stringify({ version: 2, exportedAt: new Date().toISOString(), plan: store.getPlan(), checkins: store.listCheckins() }, null, 2);

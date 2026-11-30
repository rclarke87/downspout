import { PALETTE_SIZE, isMonthKey, type Bucket, type Debt, type OneOff, type Plan, type Threshold } from "./model.ts";

const MAX = 1e9;
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && Math.abs(x) < MAX;
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
export const isSlug = (s: unknown): s is string => typeof s === "string" && /^[a-z][a-z0-9_-]{0,23}$/.test(s);
const text = (s: unknown, max: number): s is string => typeof s === "string" && s.trim().length >= 1 && s.length <= max;

function validateThreshold(t: unknown, debtIds: Set<string>, where: string): Threshold | string {
  if (!isObj(t)) return `${where} must be an object`;
  switch (t.kind) {
    case "amount": return isNum(t.amount) && t.amount >= 0 ? { kind: "amount", amount: t.amount } : `${where}: amount must be a number >= 0`;
    case "months":
      if (!isNum(t.months) || t.months < 0 || t.months > 1200) return `${where}: months must be 0 to 1200`;
      if (t.of !== "essentials" && t.of !== "pay") return `${where}: months of must be essentials or pay`;
      return { kind: "months", of: t.of, months: t.months };
    case "debt": return typeof t.debtId === "string" && debtIds.has(t.debtId) ? { kind: "debt", debtId: t.debtId } : `${where}: unknown debt`;
    case "runway": return isNum(t.months) && t.months >= 0 && t.months <= 1200 ? { kind: "runway", months: t.months } : `${where}: runway months must be 0 to 1200`;
    default: return `${where}: unknown threshold kind`;
  }
}

/** Validate and sanitise a whole plan (income and bills, buckets, debts, one-offs). Returns a clean copy or an error message. */
export function validatePlan(x: unknown): Plan | string {
  if (!isObj(x)) return "plan must be an object";
  const c = x.config;
  if (!isObj(c)) return "config must be an object";
  const config = {} as Plan["config"];
  for (const k of ["pay", "needs", "spend", "annual"] as const) {
    if (!isNum(c[k]) || (c[k] as number) < 0) return `config.${k} must be a number >= 0`;
    config[k] = c[k] as number;
  }
  if (typeof c.currency !== "string" || c.currency.trim().length < 1 || c.currency.length > 4) return "config.currency must be 1 to 4 characters";
  config.currency = c.currency.trim();
  if (!Number.isInteger(c.payday) || (c.payday as number) < 0 || (c.payday as number) > 31) return "config.payday must be 0 (last working day) or a day of the month 1 to 31";
  config.payday = c.payday as number;

  if (!Array.isArray(x.debts) || x.debts.length > 20) return "debts must be a list of at most 20";
  const debts: Debt[] = [];
  for (const [i, d] of x.debts.entries()) {
    if (!isObj(d)) return `debts[${i}] must be an object`;
    if (!isSlug(d.id)) return `debts[${i}].id must be a short lowercase slug`;
    if (debts.some((e) => e.id === d.id)) return `duplicate debt id ${d.id}`;
    if (!text(d.name, 40)) return `debts[${i}].name must be 1 to 40 characters`;
    if (!isNum(d.balance) || d.balance < 0) return `debts[${i}].balance must be >= 0`;
    if (!isNum(d.apr) || d.apr < 0 || d.apr > 100) return `debts[${i}].apr must be 0 to 100`;
    if (!isNum(d.minPayment) || d.minPayment < 0) return `debts[${i}].minPayment must be >= 0`;
    debts.push({ id: d.id, name: d.name.trim(), balance: d.balance, apr: d.apr, minPayment: d.minPayment, archived: d.archived === true });
  }
  const debtIds = new Set(debts.map((d) => d.id));

  if (!Array.isArray(x.buckets) || x.buckets.length < 1 || x.buckets.length > 40) return "buckets must be a list of 1 to 40";
  const buckets: Bucket[] = [];
  for (const [i, b] of x.buckets.entries()) {
    const w = `buckets[${i}]`;
    if (!isObj(b)) return `${w} must be an object`;
    if (!isSlug(b.id)) return `${w}.id must be a short lowercase slug`;
    if (buckets.some((e) => e.id === b.id)) return `duplicate bucket id ${b.id}`;
    if (!text(b.name, 40)) return `${w}.name must be 1 to 40 characters`;
    if (b.kind !== "float" && b.kind !== "pot") return `${w}.kind must be float or pot`;
    if (!Number.isInteger(b.color) || (b.color as number) < 0 || (b.color as number) >= PALETTE_SIZE) return `${w}.color must be 0 to ${PALETTE_SIZE - 1}`;
    if (!Number.isInteger(b.tier) || (b.tier as number) < 1 || (b.tier as number) > 99) return `${w}.tier must be a whole number 1 to 99`;
    if (!isNum(b.weight) || b.weight <= 0 || b.weight > 1000) return `${w}.weight must be greater than 0`;
    if (!Array.isArray(b.thresholds) || b.thresholds.length > 6) return `${w}.thresholds must be a list of at most 6`;
    const thresholds: Threshold[] = [];
    for (const [j, t] of b.thresholds.entries()) { const r = validateThreshold(t, debtIds, `${w}.thresholds[${j}]`); if (typeof r === "string") return r; thresholds.push(r); }
    if (b.monthlyCap !== null && (!isNum(b.monthlyCap) || b.monthlyCap < 0)) return `${w}.monthlyCap must be null or >= 0`;
    if (b.debtId !== null && !(typeof b.debtId === "string" && debtIds.has(b.debtId))) return `${w}.debtId must be null or an existing debt`;
    if (!isNum(b.startBalance) || b.startBalance < 0) return `${w}.startBalance must be >= 0`;
    buckets.push({
      id: b.id, name: b.name.trim(), kind: b.kind, color: b.color as number, tier: b.tier as number, weight: b.weight, thresholds,
      monthlyCap: b.monthlyCap as number | null, countsToRunway: b.countsToRunway === true, debtId: (b.debtId as string | null) ?? null,
      market: b.market === true, startBalance: b.startBalance, archived: b.archived === true,
    });
  }
  const activeFloats = buckets.filter((b) => b.kind === "float" && !b.archived);
  if (activeFloats.length !== 1) return "there must be exactly one active float bucket (the current account)";

  if (!Array.isArray(x.events) || x.events.length > 400) return "events must be a list of at most 400";
  const events: OneOff[] = [];
  const bucketIds = new Set(buckets.map((b) => b.id));
  for (const [i, e] of x.events.entries()) {
    const w = `events[${i}]`;
    if (!isObj(e)) return `${w} must be an object`;
    if (!isSlug(e.id)) return `${w}.id must be a short lowercase slug`;
    if (events.some((o) => o.id === e.id)) return `duplicate event id ${e.id}`;
    if (!isMonthKey(e.month)) return `${w}.month must look like 2027-03`;
    if (e.kind !== "expense" && e.kind !== "income") return `${w}.kind must be expense or income`;
    if (!isNum(e.amount) || e.amount <= 0) return `${w}.amount must be greater than 0`;
    if (typeof e.label !== "string" || e.label.length > 60) return `${w}.label must be at most 60 characters`;
    if (e.kind === "expense" && !(typeof e.bucketId === "string" && bucketIds.has(e.bucketId))) return `${w}: an expense needs an existing bucket to pay from`;
    events.push({ id: e.id, month: e.month, kind: e.kind, bucketId: e.kind === "expense" ? (e.bucketId as string) : null, amount: e.amount, label: e.label });
  }
  return { config, buckets, debts, events };
}


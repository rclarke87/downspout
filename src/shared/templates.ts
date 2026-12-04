import type { Bucket, Debt, Plan } from "./model.ts";

/**
 * Starting plans. Onboarding turns a handful of answers into a Plan by picking one of three styles. They differ only in
 * numbers (buffer size, emergency fund months, how much goes to goals), never in kind, so everything can be edited later.
 *
 *   lean         small buffer, 3-month emergency fund, every debt before investing, everything else to the Freedom fund
 *   balanced     1 month buffer, 6-month emergency fund, cheap debt after the emergency fund, a goals fund beside the Freedom fund
 *   comfortable  bigger buffer and emergency fund, and a larger share of surplus to goals
 */
export type Style = "lean" | "balanced" | "comfortable";

export interface Answers {
  currency: string;
  /** Take-home pay per month. */
  pay: number;
  /** Essential costs per month: housing, bills, food, transport. */
  needs: number;
  /** Everyday spending money per month. */
  spend: number;
  /** Day of the month you are paid; 0 = last working day. */
  payday: number;
  style: Style;
  /** Balances today. */
  current: number;
  savings: number;
  investments: number;
  /** The part of `savings` already put by for goals. The rest is the emergency fund. Ignored by styles with no Goals fund. */
  goalsSaved?: number;
  debts: { name: string; balance: number; apr: number; minPayment: number }[];
}

interface StyleSpec { label: string; blurb: string; bufferMonths: number; emergencyMonths: number; goalsTarget: number; goalsWeight: number; freedomWeight: number; debtFirst: boolean }
export const STYLES: Record<Style, StyleSpec> = {
  lean: { label: "Lean", blurb: "Small buffer, 3-month emergency fund, debt cleared first, everything else into the Freedom fund.", bufferMonths: 0.5, emergencyMonths: 3, goalsTarget: 0, goalsWeight: 0, freedomWeight: 1, debtFirst: true },
  balanced: { label: "Balanced", blurb: "1 month buffer, 6-month emergency fund, a goals fund for big purchases, the rest into the Freedom fund.", bufferMonths: 1, emergencyMonths: 6, goalsTarget: 5000, goalsWeight: 1, freedomWeight: 3, debtFirst: false },
  comfortable: { label: "Comfortable", blurb: "Bigger buffer, 9-month emergency fund, half of the surplus to goals until they are funded.", bufferMonths: 1.5, emergencyMonths: 9, goalsTarget: 10000, goalsWeight: 1, freedomWeight: 1, debtFirst: false },
};

/** A debt above this APR (percent) is paid off before the emergency fund is topped up. */
export const HIGH_APR = 8;

const bucket = (b: Partial<Bucket> & Pick<Bucket, "id" | "name" | "color" | "tier">): Bucket => ({
  kind: "pot", weight: 1, thresholds: [], monthlyCap: null, countsToRunway: false, debtId: null, market: false, startBalance: 0, archived: false, ...b,
});

export function planFromAnswers(a: Answers): Plan {
  const s = STYLES[a.style];
  const debts: Debt[] = a.debts.map((d, i) => ({ id: "debt" + (i + 1), name: d.name.trim() || "Debt " + (i + 1), balance: d.balance, apr: d.apr, minPayment: d.minPayment, archived: false }));
  const early = (d: Debt) => s.debtFirst || d.apr >= HIGH_APR;
  const goalsSaved = s.goalsTarget > 0 ? Math.min(Math.max(0, a.goalsSaved ?? 0), a.savings) : 0;
  const buckets: Bucket[] = [
    bucket({ id: "float", name: "Current account", kind: "float", color: 0, tier: 1, countsToRunway: true, startBalance: a.current, thresholds: [{ kind: "months", of: "pay", months: s.bufferMonths }] }),
  ];
  for (const d of debts) {
    buckets.push(bucket({ id: "pot-" + d.id, name: `${d.name} payoff`, color: 3, tier: early(d) ? 2 : 4, debtId: d.id, thresholds: [{ kind: "debt", debtId: d.id }] }));
  }
  buckets.push(bucket({ id: "emergency", name: "Emergency fund", color: 1, tier: 3, countsToRunway: true, startBalance: a.savings - goalsSaved, thresholds: [{ kind: "runway", months: s.emergencyMonths }] }));
  if (s.goalsTarget > 0) buckets.push(bucket({ id: "goals", name: "Goals fund", color: 2, tier: 5, weight: s.goalsWeight, startBalance: goalsSaved, thresholds: [{ kind: "amount", amount: s.goalsTarget }] }));
  buckets.push(bucket({ id: "freedom", name: "Freedom fund", color: 4, tier: 5, weight: s.freedomWeight, market: true, startBalance: a.investments, thresholds: [] }));
  return { config: { pay: a.pay, needs: a.needs, spend: a.spend, annual: 0, currency: a.currency, payday: a.payday }, buckets, debts, events: [] };
}

/** The sample plan used by tests and as the first-load placeholder. Not anyone's real figures. */
export const SAMPLE_ANSWERS: Answers = {
  currency: "£", pay: 3000, needs: 1500, spend: 500, payday: 0, style: "balanced",
  current: 3000, savings: 2000, investments: 8000, debts: [],
};
export const defaultPlan = (): Plan => planFromAnswers(SAMPLE_ANSWERS);

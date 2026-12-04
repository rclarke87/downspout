/**
 * The money model. Pure: no DOM, no I/O. Shared by the server (validation, CSV), the web UI and the tests.
 *
 * A PLAN is data the user edits: income and costs, BUCKETS, DEBTS and planned one-offs. Each payday, free cash is
 * poured into the buckets by one generic rule:
 *
 *   - buckets are grouped into TIERS, filled in ascending order (tier 1 first = the priority bucket);
 *   - inside a tier, buckets fill together in proportion to their WEIGHT;
 *   - a bucket stops accepting money at its LIMIT (the largest of its thresholds), or after its
 *     MONTHLY CAP, whichever comes first; whatever it does not take overflows to the next tier;
 *   - a bucket with no thresholds never fills: it is the final sink.
 *
 * The starting plans (src/shared/templates.ts) are just data in this shape. Balances can go DOWN as well as up (spending, a one-off expense paid from any bucket): the engine
 * simply refills according to the same rules at the next payday.
 *
 * Vocabulary: the FLOAT bucket is the current account. Its balance in a state is the FLOAT LEVEL (cash excluding what
 * is still due to leave for debt payments); in a check-in it is the whole account balance, and DUE is held on top.
 */

// ---------- types ----------
export type Threshold =
  | { kind: "amount"; amount: number }                              // stop at a fixed amount
  | { kind: "months"; of: "essentials" | "pay"; months: number }    // stop at N months of essentials / take-home
  | { kind: "debt"; debtId: string }                                // stop at the balance of a debt (a payoff pot)
  | { kind: "runway"; months: number };                             // keep filling until the runway buckets hold N months of essentials

export interface Bucket {
  id: string;
  name: string;
  /** "float" = the current account (exactly one active). "pot" = any other bucket. */
  kind: "float" | "pot";
  /** Palette slot 0-7. */
  color: number;
  /** 1 = filled first. Buckets sharing a tier fill together. */
  tier: number;
  /** Share of the tier's money while several buckets fill together. */
  weight: number;
  /** Overflow point = the LARGEST of these. Empty = never full (a sink). */
  thresholds: Threshold[];
  /** Most money this bucket accepts in one month (e.g. an account that takes 200 a month). null = unlimited. */
  monthlyCap: number | null;
  /** Counts towards the runway (emergency cash). */
  countsToRunway: boolean;
  /** A payoff pot: when its balance covers this debt the debt is paid off in one payment. */
  debtId: string | null;
  /** Balance moves with a market (an index fund): drift from the expected value is recorded as a market move, not saving. */
  market: boolean;
  /** Balance used for months before the first check-in. For the float bucket: the whole current account balance. */
  startBalance: number;
  archived: boolean;
}

export interface Debt {
  id: string;
  name: string;
  balance: number;
  apr: number;
  minPayment: number;
  archived: boolean;
}

export interface OneOff {
  id: string;
  month: string;          // YYYY-MM
  kind: "expense" | "income";
  /** expense: the bucket it is paid from. income: ignored (it joins that month's free cash). */
  bucketId: string | null;
  amount: number;
  label: string;
}

/** needs = essential costs (housing, bills, food, transport); spend = everyday spending money; payday = day of month, 0 = last working day. */
export interface Config { pay: number; needs: number; spend: number; annual: number; currency: string; payday: number }

export interface Plan { config: Config; buckets: Bucket[]; debts: Debt[]; events: OneOff[] }

/** The plan reduced to what the engine needs: active buckets sorted by tier, active debts. */
export interface Model { cfg: Config; buckets: Bucket[]; debts: Debt[]; events: OneOff[] }

export interface State { bal: Record<string, number>; debt: Record<string, number> }

export interface BucketInfo { room: number; cap: number | null; pool: number }
export interface Alloc {
  to: Record<string, number>;
  payoffs: Record<string, number>;
  /** Leftover in a payoff pot after its debt cleared, released back into free cash. */
  released: number;
  info: Record<string, BucketInfo>;
  unallocated: number;
  // forward-simulation extras
  debtPaid?: Record<string, { paid: number; interest: number }>;
  freed?: number;
  expenses?: number;
  income?: number;
}

export const EPS = 0.005;
export const HORIZON = 120;
export const PALETTE_SIZE = 8;

export const round2 = (n: number): number => Math.round(n * 100) / 100;

export function buildModel(p: Plan): Model {
  const buckets = p.buckets.filter((b) => !b.archived).map((b, i) => ({ b, i }))
    .sort((x, y) => x.b.tier - y.b.tier || x.i - y.i).map((x) => x.b);
  return { cfg: p.config, buckets, debts: p.debts.filter((d) => !d.archived), events: p.events };
}

export const floatBucket = (m: Model): Bucket | undefined => m.buckets.find((b) => b.kind === "float");

// ---------- dates ----------
export const idx = (key: string): number => { const p = key.split("-"); return +p[0] * 12 + (+p[1] - 1); };
export const keyOf = (i: number): string => { const y = Math.floor(i / 12), mo = (i % 12) + 1; return `${y}-${mo < 10 ? "0" : ""}${mo}`; };
export const monthKey = (d: Date): string => keyOf(d.getFullYear() * 12 + d.getMonth());
export const lbl = (key: string): string => { const p = key.split("-"); return new Date(+p[0], +p[1] - 1, 1).toLocaleDateString("en-GB", { month: "short", year: "numeric" }); };
export const lblS = (key: string): string => { const p = key.split("-"); return new Date(+p[0], +p[1] - 1, 1).toLocaleDateString("en-GB", { month: "short", year: "2-digit" }); };
/** The payday in a month: a day of the month (clamped to the month length), or 0 for the last working day (Mon-Fri). */
export function paydayOf(key: string, day: number): Date {
  const p = key.split("-"), last = new Date(+p[0], +p[1], 0);
  if (day > 0) return new Date(+p[0], +p[1] - 1, Math.min(day, last.getDate()));
  while (last.getDay() === 0 || last.getDay() === 6) last.setDate(last.getDate() - 1);
  return last;
}
export const isMonthKey = (s: unknown): s is string => typeof s === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);

// ---------- derived quantities ----------
const openDebts = (m: Model, st: State): Debt[] => m.debts.filter((d) => (st.debt[d.id] ?? 0) > EPS);
/** Cash that must still leave the account for debt payments before the next payday. */
export const dueOf = (m: Model, st: State): number => openDebts(m, st).reduce((s, d) => s + d.minPayment, 0);
/** Monthly essentials: essential costs + minimum payments on open debts. */
export const essentials = (m: Model, st: State): number => m.cfg.needs + dueOf(m, st);
/** Free cash each payday: take-home minus essential costs, ALL debt minimums, spending money and the yearly-bills set-aside. */
export const planSpare = (m: Model): number =>
  Math.max(0, m.cfg.pay - m.cfg.needs - m.debts.reduce((s, d) => s + d.minPayment, 0) - m.cfg.spend - m.cfg.annual);
export const runwayCash = (m: Model, st: State): number => m.buckets.filter((b) => b.countsToRunway).reduce((s, b) => s + (st.bal[b.id] ?? 0), 0);
export const runwayMonths = (m: Model, st: State): number => runwayCash(m, st) / essentials(m, st);
/** Net worth: every bucket, plus the cash held for debt payments, minus debts. */
export const netWorth = (m: Model, st: State): number =>
  m.buckets.reduce((s, b) => s + (st.bal[b.id] ?? 0), 0) + dueOf(m, st) - m.debts.reduce((s, d) => s + (st.debt[d.id] ?? 0), 0);

function thresholdRoom(m: Model, st: State, b: Bucket, t: Threshold): number {
  const bal = st.bal[b.id] ?? 0;
  switch (t.kind) {
    case "amount": return t.amount - bal;
    case "months": return t.months * (t.of === "pay" ? m.cfg.pay : essentials(m, st)) - bal;
    case "debt": return (st.debt[t.debtId] ?? 0) - bal;
    case "runway": return t.months * essentials(m, st) - runwayCash(m, st);
  }
}
/** Room left before this bucket overflows (Infinity for a sink). */
export function roomOf(m: Model, st: State, b: Bucket): number {
  if (b.thresholds.length === 0) return Infinity;
  return Math.max(0, ...b.thresholds.map((t) => thresholdRoom(m, st, b, t)));
}
/** The balance at which this bucket counts as full, even when it already holds more. null for a sink. For display. */
export function limitOf(m: Model, st: State, b: Bucket): number | null {
  if (b.thresholds.length === 0) return null;
  return Math.max(0, (st.bal[b.id] ?? 0) + Math.max(...b.thresholds.map((t) => thresholdRoom(m, st, b, t))));
}
/** The overflow point as a balance, or null for a sink. */
export function targetOf(m: Model, st: State, b: Bucket): number | null {
  const r = roomOf(m, st, b);
  return Number.isFinite(r) ? (st.bal[b.id] ?? 0) + r : null;
}

// ---------- the allocation ----------
function fillTier(group: Bucket[], rooms: number[], pool: number): { give: number[]; pool: number } {
  const give = group.map(() => 0);
  let active = group.map((_, i) => i).filter((i) => rooms[i] > EPS && group[i].weight > 0);
  while (pool > EPS && active.length) {
    const W = active.reduce((s, i) => s + group[i].weight, 0);
    const capped = active.find((i) => rooms[i] - give[i] <= (pool * group[i].weight) / W + EPS);
    if (capped === undefined) { for (const i of active) give[i] += (pool * group[i].weight) / W; pool = 0; break; }
    const take = rooms[capped] - give[capped];
    give[capped] += take; pool -= take;
    active = active.filter((i) => i !== capped);
  }
  return { give, pool };
}

/** One payday's allocation of `spare` across the buckets. */
export function allocate(m: Model, st0: State, spare: number): [State, Alloc] {
  const st: State = { bal: { ...st0.bal }, debt: { ...st0.debt } };
  const a: Alloc = { to: {}, payoffs: {}, released: 0, info: {}, unallocated: 0 };
  let r = spare;
  // a payoff pot whose debt is already cleared releases what is left
  for (const b of m.buckets) {
    if (b.debtId && (st.debt[b.debtId] ?? 0) <= EPS && (st.bal[b.id] ?? 0) > EPS) { r += st.bal[b.id]; a.released += st.bal[b.id]; st.bal[b.id] = 0; }
  }
  const tiers = [...new Set(m.buckets.map((b) => b.tier))].sort((x, y) => x - y);
  for (const t of tiers) {
    const group = m.buckets.filter((b) => b.tier === t);
    const rooms = group.map((b) => Math.min(roomOf(m, st, b), b.monthlyCap ?? Infinity));
    group.forEach((b, i) => { a.info[b.id] = { room: roomOf(m, st, b), cap: b.monthlyCap, pool: r }; void rooms[i]; });
    const { give, pool } = fillTier(group, rooms, r);
    group.forEach((b, i) => { if (give[i] > 0) { st.bal[b.id] = (st.bal[b.id] ?? 0) + give[i]; a.to[b.id] = (a.to[b.id] ?? 0) + give[i]; } });
    r = pool;
  }
  // a payoff pot that now covers its debt pays it off in one payment
  for (const b of m.buckets) {
    if (!b.debtId) continue;
    const owed = st.debt[b.debtId] ?? 0;
    if (owed > EPS && (st.bal[b.id] ?? 0) >= owed - EPS) { a.payoffs[b.debtId] = owed; st.bal[b.id] -= owed; st.debt[b.debtId] = 0; }
  }
  a.unallocated = r;
  return [st, a];
}

export function startState(m: Model): State {
  const st: State = { bal: {}, debt: {} };
  for (const d of m.debts) st.debt[d.id] = d.balance;
  const due = dueOf(m, st);
  for (const b of m.buckets) st.bal[b.id] = b.kind === "float" ? Math.max(0, b.startBalance - due) : b.startBalance;
  return st;
}

export interface Sim { st: State[]; al: (Alloc | null)[]; mid: (State | null)[] }

/**
 * One month forward: debts accrue interest and their minimum leaves, planned one-offs are applied (an expense can be
 * paid from ANY bucket, so balances can fall), then free cash is allocated.
 */
export function step(m: Model, s: State, spare: number, month: string | null): [State, Alloc, State] {
  const st: State = { bal: { ...s.bal }, debt: { ...s.debt } };
  let r = spare, freed = 0, expenses = 0, income = 0;
  const debtPaid: Record<string, { paid: number; interest: number }> = {};
  for (const d of m.debts) {
    const bal = st.debt[d.id] ?? 0;
    if (bal > EPS) {
      const owed = bal * (1 + d.apr / 1200), p = Math.min(d.minPayment, owed);
      debtPaid[d.id] = { paid: p, interest: bal * d.apr / 1200 };
      st.debt[d.id] = owed - p < EPS ? 0 : owed - p; freed += d.minPayment - p;
    } else { freed += d.minPayment; }
  }
  r += freed;
  if (month) {
    for (const e of m.events) {
      if (e.month !== month) continue;
      if (e.kind === "income") { r += e.amount; income += e.amount; }
      else if (e.bucketId && e.bucketId in st.bal) { const take = Math.min(e.amount, st.bal[e.bucketId]); st.bal[e.bucketId] -= take; expenses += take; }
    }
  }
  const mid: State = { bal: { ...st.bal }, debt: { ...st.debt } };
  const [out, a] = allocate(m, st, r);
  a.debtPaid = debtPaid; a.freed = freed; a.expenses = expenses; a.income = income;
  return [out, a, mid];
}

export function runSim(m: Model, s0: State, spare: number, baseKey: string | null, horizon = HORIZON): Sim {
  const st: State[] = [s0], al: (Alloc | null)[] = [null], mid: (State | null)[] = [null];
  let s = s0;
  for (let i = 1; i <= horizon; i++) {
    const [n, a, md] = step(m, s, spare, baseKey ? keyOf(idx(baseKey) + i) : null);
    s = n; st.push(n); al.push(a); mid.push(md);
  }
  return { st, al, mid };
}

// ---------- milestones (derived from the plan) ----------
export interface Milestone { id: string; title: string; hit: (m: Model, s: State, a: Alloc | null | undefined) => boolean }
/** Currency symbol used in the engine's own sentences (milestones, the verdict). The UI sets it from the plan. */
let CUR = "£";
export const setCurrency = (c: string): void => { CUR = c; };
export const currency = (): string => CUR;
const g = (n: number): string => CUR + Math.round(n).toLocaleString("en-GB");

/** Milestones come from the plan: each bucket filling, the runway, each debt clearing, each sink starting to receive. */
export function milestonesFor(m: Model, ref: State): Milestone[] {
  const out: Milestone[] = [];
  for (const b of m.buckets) {
    if (b.thresholds.length === 0) {
      out.push({ id: `recv:${b.id}`, title: `${b.name} starts receiving money`, hit: (_m, _s, a) => !!a && (a.to[b.id] ?? 0) > 0.5 });
      continue;
    }
    const t = targetOf(m, ref, b);
    const only = b.thresholds.every((x) => x.kind === "runway");
    if (only) continue; // reported as the runway milestone
    out.push({
      id: `full:${b.id}`, title: `${b.name} full${t !== null ? " at " + g(t) : ""}`,
      hit: (mm, s) => { const bb = mm.buckets.find((x) => x.id === b.id); return !!bb && roomOf(mm, s, bb) <= EPS; },
    });
  }
  const rw = m.buckets.flatMap((b) => b.thresholds).find((t): t is Extract<Threshold, { kind: "runway" }> => t.kind === "runway");
  if (rw) {
    out.push({ id: "runway", title: `${rw.months} months of cash cover: ${g(rw.months * essentials(m, ref))} across the cover buckets`, hit: (mm, s) => runwayCash(mm, s) >= rw.months * essentials(mm, s) - 0.5 });
  }
  for (const d of m.debts) out.push({ id: `debt:${d.id}`, title: `${d.name} cleared`, hit: (_m, s) => (s.debt[d.id] ?? 0) <= EPS });
  return out;
}
export function firstHit(m: Model, ms: Milestone, sim: Sim): number {
  for (let j = 0; j <= HORIZON; j++) if (ms.hit(m, sim.st[j], sim.al[j])) return j;
  return -1;
}

// ---------- check-ins ----------
export interface Values { balances: Record<string, number>; debts: Record<string, number>; due: number }
export interface After { balances: Record<string, number>; debts: Record<string, number>; due: number }

export interface Checkin {
  schema: 2;
  month: string;
  savedAt: string;
  /** false = draft: transfers not confirmed, excluded from the plan. */
  done: boolean;
  note: string;
  in: Values & { spent?: number | null };
  assumed: string[];
  /** New money this month (above the held float, after due). */
  avail: number;
  alloc: Record<string, number>;
  payoffs: Record<string, number>;
  after: After;
  nw: number;
  /** Movement of market-valued buckets not explained by money put in. */
  market: number;
  ticks: string[];
}

const floatId = (m: Model): string => floatBucket(m)?.id ?? "";

/** After-state of a check-in as an engine state (float = level, i.e. without what is held for debts). */
export function stateFromAfter(m: Model, a: After): State {
  const st: State = { bal: {}, debt: { ...a.debts } };
  for (const b of m.buckets) {
    const v = a.balances[b.id] ?? 0;
    st.bal[b.id] = b.kind === "float" ? Math.max(0, v - a.due) : v;
  }
  for (const d of m.debts) if (!(d.id in st.debt)) st.debt[d.id] = d.balance;
  return st;
}

export interface Expected { balances: Record<string, number>; debts: Record<string, number>; due: number; curGuess: boolean }

export function expectedFor(m: Model, done: Checkin[], key: string): Expected {
  let prev: Checkin | null = null;
  for (const k of done) if (k.month < key) prev = k;
  const fid = floatId(m);
  if (prev) {
    const n = Math.min(HORIZON, Math.max(1, idx(key) - idx(prev.month)));
    const sim = runSim(m, stateFromAfter(m, prev.after), planSpare(m), prev.month, n);
    const mid = sim.mid[n]!, due = dueOf(m, mid);
    const balances: Record<string, number> = {};
    for (const b of m.buckets) balances[b.id] = b.kind === "float" ? mid.bal[b.id] + due + planSpare(m) : mid.bal[b.id];
    return { balances, debts: { ...mid.debt }, due, curGuess: true };
  }
  const st = startState(m), due = dueOf(m, st);
  const balances: Record<string, number> = {};
  for (const b of m.buckets) balances[b.id] = b.id === fid ? b.startBalance : b.startBalance;
  return { balances, debts: { ...st.debt }, due, curGuess: false };
}

export const parseNum = (s: string | undefined): number | null => { if (s === undefined || s === "") return null; const x = parseFloat(s); return Number.isFinite(x) ? x : null; };

export interface Effective { v: { balances: Record<string, number | null>; debts: Record<string, number>; due: number }; e: Expected; assumed: string[] }
/** typed keys: `b:<bucketId>`, `d:<debtId>`, `due`. A blank box assumes the expected value (the float must be typed after the first month). */
export function effective(m: Model, done: Checkin[], key: string, typed: Record<string, string>): Effective {
  const e = expectedFor(m, done, key), fid = floatId(m);
  const balances: Record<string, number | null> = {}, debts: Record<string, number> = {}, assumed: string[] = [];
  for (const b of m.buckets) {
    const t = parseNum(typed["b:" + b.id]);
    if (t !== null) balances[b.id] = t;
    else if (b.id === fid && e.curGuess) balances[b.id] = null;
    else { balances[b.id] = e.balances[b.id]; assumed.push("b:" + b.id); }
  }
  for (const d of m.debts) {
    const t = parseNum(typed["d:" + d.id]);
    if (t !== null) debts[d.id] = t; else { debts[d.id] = e.debts[d.id] ?? d.balance; assumed.push("d:" + d.id); }
  }
  const td = parseNum(typed.due);
  let due: number;
  if (td !== null) due = td;
  else { due = m.debts.filter((d) => debts[d.id] > EPS).reduce((s, d) => s + d.minPayment, 0); assumed.push("due"); }
  return { v: { balances, debts, due }, e, assumed };
}

export interface Result { newMoney: number; level: number; a: Alloc; st: State; moved: number; after: After; nw: number }

export function compute(m: Model, done: Checkin[], key: string, v: Values): Result {
  let prev: Checkin | null = null;
  for (const k of done) if (k.month < key) prev = k;
  const fb = floatBucket(m);
  if (!fb) throw new Error("the plan has no float bucket");
  const avail = Math.max(0, (v.balances[fb.id] ?? 0) - v.due);
  const base = prev ? Math.max(0, (prev.after.balances[fb.id] ?? 0) - prev.after.due) : avail;
  const st0: State = { bal: {}, debt: { ...v.debts } };
  for (const b of m.buckets) st0.bal[b.id] = b.id === fb.id ? 0 : (v.balances[b.id] ?? 0);
  const cap = targetOf(m, { bal: { ...st0.bal, [fb.id]: 0 }, debt: st0.debt }, fb);
  const level = Math.min(avail, base, cap ?? Infinity), newMoney = avail - level;
  st0.bal[fb.id] = level;
  const [st, a] = allocate(m, st0, newMoney);
  const moved = Object.entries(a.to).filter(([id]) => id !== fb.id).reduce((s, [, x]) => s + x, 0) - a.released;
  const balances: Record<string, number> = {};
  for (const b of m.buckets) balances[b.id] = round2(b.id === fb.id ? (v.balances[fb.id] ?? 0) - moved : st.bal[b.id]);
  const debts: Record<string, number> = {};
  for (const d of m.debts) debts[d.id] = round2(st.debt[d.id] ?? 0);
  const after: After = { balances, debts, due: round2(dueOf(m, st)) };
  return { newMoney, level, a, st, moved, after, nw: round2(netWorthAfter(m, after)) };
}

export function netWorthAfter(m: Model, a: After): number {
  return m.buckets.reduce((s, b) => s + (a.balances[b.id] ?? 0), 0) - m.debts.reduce((s, d) => s + (a.debts[d.id] ?? 0), 0);
}

/** The transfers the owner makes by hand, in waterfall order. */
export interface Transfer { id: string; label: string; amount: number }
export function transfers(m: Model, r: Result): Transfer[] {
  const out: Transfer[] = [];
  for (const b of m.buckets) {
    if (b.kind === "float") continue;
    const x = r.a.to[b.id] ?? 0;
    if (x > EPS) out.push({ id: "m_" + b.id, label: `Move to ${b.name}`, amount: x });
  }
  for (const d of m.debts) {
    const x = r.a.payoffs[d.id] ?? 0;
    if (x > EPS) {
      const pot = m.buckets.find((b) => b.debtId === d.id);
      out.push({ id: "p_" + d.id, label: `Pay ${d.name} in full${pot ? " from " + pot.name : ""}`, amount: x });
    }
  }
  if (r.a.released > EPS) out.push({ id: "rel", label: "Move what is left in the payoff pot on to the next buckets", amount: r.a.released });
  return out;
}

/** Month a debt clears if the plan is followed from this position. */
export function debtClearKey(m: Model, debtId: string, after: After, month: string): string | null {
  const sim = runSim(m, stateFromAfter(m, after), planSpare(m), month);
  const ms = milestonesFor(m, sim.st[0]).find((x) => x.id === "debt:" + debtId);
  if (!ms) return null;
  const j = firstHit(m, ms, sim);
  return j < 0 ? null : keyOf(idx(month) + j);
}

export interface Verdict { headline: string; lines: string[] }
/** The 10-second answer: what to move, whether it is on plan, when the debts clear. */
export function verdict(m: Model, done: Checkin[], key: string, r: Result, spentActual: number | null, spend = m.cfg.spend): Verdict {
  const fb = floatBucket(m)!;
  const t = transfers(m, r), lines: string[] = [];
  const total = t.filter((x) => x.id.startsWith("m_")).reduce((s, x) => s + x.amount, 0);
  const floatLevel = (r.after.balances[fb.id] ?? 0) - r.after.due;
  const floatTarget = targetOf(m, { bal: { ...r.st.bal, [fb.id]: 0 }, debt: r.st.debt }, fb);
  const headline = t.length === 0
    ? (floatTarget === null || floatLevel >= floatTarget - EPS ? "Nothing to move." : `Nothing to move. ${fb.name} is building: ${g(floatLevel)} of ${g(floatTarget)}.`)
    : `Move ${CUR}${total.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} in ${t.length} transfer${t.length > 1 ? "s" : ""}.`;
  const first = done[0];
  if (first) {
    const pi = idx(key) - idx(first.month);
    if (pi >= 0 && pi <= HORIZON) {
      const sim = runSim(m, stateFromAfter(m, first.after), planSpare(m), first.month);
      const diff = r.nw - netWorth(m, sim.st[pi]);
      lines.push(Math.abs(diff) < 50 ? "On plan." : diff > 0 ? `${g(diff)} ahead of plan.` : `${g(-diff)} behind plan.`);
    }
  }
  for (const d of m.debts) {
    if ((r.after.debts[d.id] ?? 0) <= EPS) { lines.push(`${d.name} is cleared.`); continue; }
    const clear = debtClearKey(m, d.id, r.after, key);
    if (clear) lines.push(`${d.name} clears ${lbl(clear)} if you keep to the plan.`);
  }
  if (spentActual !== null && spend > 0 && spentActual > spend * 1.25) lines.push(`You spent ${g(spentActual - spend)} more than the ${g(spend)} you planned.`);
  return { headline, lines };
}

/** Status of a bucket after an allocation, for display. */
export type BucketStatus = "full" | "filling" | "limit" | "waiting" | "sink";
export function statusOf(info: BucketInfo | undefined, to: number): BucketStatus {
  if (!info) return "waiting";
  if (!Number.isFinite(info.room)) return to > EPS ? "sink" : "waiting";
  if (info.room <= EPS) return "full";
  if (to > EPS) return info.cap !== null && to >= info.cap - EPS ? "limit" : "filling";
  return info.pool <= EPS ? "waiting" : "limit";
}

import { describe, expect, test } from "bun:test";
import {
  EPS, allocate, buildModel, compute, dueOf, effective, essentials, expectedFor, firstHit, floatBucket, idx, isMonthKey, keyOf,
  paydayOf, milestonesFor, netWorth, planSpare, roomOf, runSim, setCurrency, startState, statusOf, step, transfers, verdict,
  type Bucket, type Checkin, type Model, type Plan, type State, type Values,
} from "../src/shared/model.ts";
import { STYLES, SAMPLE_ANSWERS, defaultPlan, planFromAnswers, type Answers, type Style } from "../src/shared/templates.ts";
import { validatePlan } from "../src/shared/plan.ts";

const m = buildModel(defaultPlan());
const bal = (st: State, id: string) => st.bal[id];

/** A small custom plan: a float plus whatever buckets the test passes in. Pay 3000, no costs, so free cash = 3000. */
function customPlan(buckets: Partial<Bucket>[], extra: Partial<Plan> = {}): Model {
  const base = defaultPlan();
  const full = (b: Partial<Bucket>, i: number): Bucket => ({ id: "b" + i, name: "B" + i, kind: "pot", color: i, tier: i + 1, weight: 1, thresholds: [], monthlyCap: null, countsToRunway: false, debtId: null, market: false, startBalance: 0, archived: false, ...b });
  return buildModel({ ...base, config: { pay: 3000, needs: 0, spend: 0, annual: 0, currency: "£", payday: 0 }, debts: [], buckets: buckets.map(full), events: [], ...extra });
}
const zero = (mm: Model): State => ({ bal: Object.fromEntries(mm.buckets.map((b) => [b.id, 0])), debt: {} });
const withDebt = (style: Style, apr: number, balance = 2000, minPayment = 60): Model =>
  buildModel(planFromAnswers({ ...SAMPLE_ANSWERS, style, debts: [{ name: "Card", balance, apr, minPayment }] }));

describe("definitions on the sample plan", () => {
  test("essentials, free cash and the buffer", () => {
    const st = startState(m);
    expect(essentials(m, st)).toBe(1500);
    expect(planSpare(m)).toBe(1000);
    expect(floatBucket(m)!.thresholds[0]).toEqual({ kind: "months", of: "pay", months: 1 });
  });
  test("the buffer excludes debt payments that are still due", () => {
    const mm = withDebt("balanced", 20);
    const st = startState(mm);
    expect(dueOf(mm, st)).toBe(60);
    expect(bal(st, "float")).toBe(3000 - 60);
    expect(planSpare(mm)).toBe(1000 - 60);
  });
});

describe("generic waterfall rules", () => {
  test("tiers fill in priority order, whatever order they are listed in", () => {
    const mm = customPlan([{ id: "late", tier: 2, thresholds: [{ kind: "amount", amount: 1000 }] }, { id: "first", tier: 1, thresholds: [{ kind: "amount", amount: 1000 }] }]);
    const [st] = allocate(mm, zero(mm), 1500);
    expect(st.bal.first).toBeCloseTo(1000, 2);
    expect(st.bal.late).toBeCloseTo(500, 2);
  });
  test("buckets in one tier fill together in proportion to weight", () => {
    const mm = customPlan([{ id: "x", tier: 1, weight: 1, thresholds: [{ kind: "amount", amount: 5000 }] }, { id: "y", tier: 1, weight: 3, thresholds: [{ kind: "amount", amount: 5000 }] }]);
    const [st] = allocate(mm, zero(mm), 1000);
    expect(st.bal.x).toBeCloseTo(250, 2);
    expect(st.bal.y).toBeCloseTo(750, 2);
  });
  test("when one bucket in a tier fills, the rest of its share goes to the others", () => {
    const mm = customPlan([{ id: "x", tier: 1, weight: 1, thresholds: [{ kind: "amount", amount: 100 }] }, { id: "y", tier: 1, weight: 1, thresholds: [{ kind: "amount", amount: 5000 }] }]);
    const [st] = allocate(mm, zero(mm), 1000);
    expect(st.bal.x).toBeCloseTo(100, 2);
    expect(st.bal.y).toBeCloseTo(900, 2);
  });
  test("a monthly cap stops the bucket early and the rest spills to the next priority", () => {
    const mm = customPlan([{ id: "capped", tier: 1, monthlyCap: 200, thresholds: [{ kind: "amount", amount: 10000 }] }, { id: "next", tier: 2, thresholds: [] }]);
    const [st, a] = allocate(mm, zero(mm), 1000);
    expect(st.bal.capped).toBeCloseTo(200, 2);
    expect(st.bal.next).toBeCloseTo(800, 2);
    expect(statusOf(a.info.capped, a.to.capped)).toBe("limit");
  });
  test("a bucket with no threshold is a sink that takes the rest", () => {
    const mm = customPlan([{ id: "a", tier: 1, thresholds: [{ kind: "amount", amount: 300 }] }, { id: "sink", tier: 2, thresholds: [] }]);
    const [st, a] = allocate(mm, zero(mm), 10000);
    expect(st.bal.sink).toBeCloseTo(9700, 2);
    expect(a.unallocated).toBeCloseTo(0, 5);
  });
  test("with no sink, what nothing accepts is left unallocated", () => {
    const mm = customPlan([{ id: "a", tier: 1, thresholds: [{ kind: "amount", amount: 300 }] }]);
    const [, a] = allocate(mm, zero(mm), 1000);
    expect(a.unallocated).toBeCloseTo(700, 2);
  });
  test("the overflow point is the LARGEST of a bucket's thresholds", () => {
    const mm = customPlan([{ id: "a", tier: 1, thresholds: [{ kind: "amount", amount: 100 }, { kind: "amount", amount: 400 }] }]);
    expect(roomOf(mm, zero(mm), mm.buckets[0])).toBe(400);
  });
  test("a threshold can follow a month of take-home or of essentials", () => {
    const mm = customPlan([{ id: "a", tier: 1, thresholds: [{ kind: "months", of: "pay", months: 2 }] }]);
    expect(roomOf(mm, zero(mm), mm.buckets[0])).toBe(6000);
  });
  test("a runway threshold keeps a bucket filling until the runway buckets hold N months of essentials", () => {
    const mm = customPlan([
      { id: "cash", tier: 1, countsToRunway: true, thresholds: [{ kind: "amount", amount: 1000 }] },
      { id: "top", tier: 2, countsToRunway: true, thresholds: [{ kind: "runway", months: 2 }] },
    ], { config: { pay: 3000, needs: 500, spend: 0, annual: 0, currency: "£", payday: 0 } });
    const [st] = allocate(mm, zero(mm), 100000);
    expect(st.bal.cash).toBeCloseTo(1000, 2);
    expect(st.bal.top).toBeCloseTo(0, 2 + 3); // 2 months x 500 = 1000, already covered by cash
    const mm2 = customPlan([
      { id: "cash", tier: 1, countsToRunway: true, thresholds: [{ kind: "amount", amount: 400 }] },
      { id: "top", tier: 2, countsToRunway: true, thresholds: [{ kind: "runway", months: 2 }] },
    ], { config: { pay: 3000, needs: 500, spend: 0, annual: 0, currency: "£", payday: 0 } });
    const [s2] = allocate(mm2, zero(mm2), 100000);
    expect(s2.bal.top).toBeCloseTo(600, 2);
  });
});
describe("the starting plans", () => {
  const order = (mm: Model) => mm.buckets.map((b) => b.id);
  test("every style and debt mix passes plan validation", () => {
    for (const style of Object.keys(STYLES) as Style[]) {
      for (const debts of [[], [{ name: "Card", balance: 3000, apr: 22, minPayment: 90 }], [{ name: "Car", balance: 9000, apr: 4, minPayment: 250 }, { name: "Card", balance: 500, apr: 19, minPayment: 25 }]]) {
        const p = planFromAnswers({ ...SAMPLE_ANSWERS, style, debts });
        expect(typeof validatePlan(p)).toBe("object");
      }
    }
  });
  test("balanced: buffer, emergency fund, then goals and the Freedom fund share the last tier", () => {
    expect(order(m)).toEqual(["float", "emergency", "goals", "freedom"]);
    const [st, a] = allocate(m, { bal: { float: 3000, emergency: 9000, goals: 0, freedom: 0 }, debt: {} }, 1000);
    expect(a.to.goals).toBeCloseTo(250, 2);
    expect(a.to.freedom).toBeCloseTo(750, 2);
    expect(st.bal.freedom).toBeCloseTo(750, 2);
  });
  test("savings can be shared between the emergency fund and goals", () => {
    const start = (style: Style, goalsSaved: number) => Object.fromEntries(planFromAnswers({ ...SAMPLE_ANSWERS, style, savings: 2000, goalsSaved }).buckets.map((b) => [b.id, b.startBalance]));
    expect(start("balanced", 500)).toMatchObject({ emergency: 1500, goals: 500 });
    expect(start("balanced", 9999)).toMatchObject({ emergency: 0, goals: 2000 });
    expect(start("lean", 500).emergency).toBe(2000);
  });
  test("lean has no goals bucket and a 3-month emergency fund", () => {
    const mm = buildModel(planFromAnswers({ ...SAMPLE_ANSWERS, style: "lean" }));
    expect(order(mm)).toEqual(["float", "emergency", "freedom"]);
    expect(mm.buckets[1].thresholds).toEqual([{ kind: "runway", months: 3 }]);
  });
  test("an expensive debt is cleared before the emergency fund fills; a cheap one waits until after it (balanced)", () => {
    const hi = withDebt("balanced", 22), lo = withDebt("balanced", 4);
    expect(order(hi)).toEqual(["float", "pot-debt1", "emergency", "goals", "freedom"]);
    expect(order(lo)).toEqual(["float", "emergency", "pot-debt1", "goals", "freedom"]);
  });
  test("lean clears every debt first, however cheap", () => {
    expect(order(withDebt("lean", 3))).toEqual(["float", "pot-debt1", "emergency", "freedom"]);
  });
  test("the payoff pot fills only to the debt, pays it in one payment, and the surplus flows on in the same month", () => {
    const mm = withDebt("balanced", 22, 1500);
    const st: State = { bal: { float: 3000, "pot-debt1": 1400, emergency: 9000, goals: 5000, freedom: 0 }, debt: { debt1: 1500 } };
    const [n, a] = allocate(mm, st, 1000);
    expect(a.payoffs.debt1).toBeCloseTo(1500, 2);
    expect(n.debt.debt1).toBe(0);
    expect(bal(n, "pot-debt1")).toBeCloseTo(0, 2);
    expect(a.to.freedom).toBeCloseTo(900, 2);
  });
  test("a payoff pot whose debt is already cleared releases what it holds", () => {
    const mm = withDebt("balanced", 22);
    const [n, a] = allocate(mm, { bal: { float: 3000, "pot-debt1": 300, emergency: 9000, goals: 5000, freedom: 0 }, debt: { debt1: 0 } }, 0);
    expect(a.released).toBeCloseTo(300, 2);
    expect(bal(n, "pot-debt1")).toBe(0);
    expect(bal(n, "freedom")).toBeGreaterThan(0);
  });
  test("simulated from the sample: the emergency fund fills first, then goals and freedom share 1:3", () => {
    const sim = runSim(m, startState(m), planSpare(m), null);
    expect(sim.al[4]!.to.emergency).toBeCloseTo(1000, 2);
    expect(sim.al[5]!.to.goals).toBeCloseTo(250, 2);
    expect(sim.al[5]!.to.freedom).toBeCloseTo(750, 2);
    const ms = milestonesFor(m, sim.st[0]);
    expect(firstHit(m, ms.find((x) => x.id === "runway")!, sim)).toBe(4);
  });
  test("net worth never falls when nothing is spent", () => {
    const sim = runSim(m, startState(m), planSpare(m), null);
    for (let i = 1; i <= 60; i++) expect(netWorth(m, sim.st[i])).toBeGreaterThanOrEqual(netWorth(m, sim.st[i - 1]) - 0.01);
  });
});

describe("balances can go down: one-offs and spending", () => {
  const withEvents = (events: Plan["events"]): Model => buildModel({ ...defaultPlan(), events });
  test("an expense paid from a bucket lowers it, and the plan refills it", () => {
    const mm = withEvents([{ id: "e1", month: "2027-06", kind: "expense", bucketId: "emergency", amount: 800, label: "repair" }]);
    const sim = runSim(mm, startState(mm), planSpare(mm), "2026-11");
    const j = idx("2027-06") - idx("2026-11");
    expect(sim.mid[j]!.bal.emergency).toBeLessThan(sim.st[j - 1].bal.emergency);
    expect(sim.al[j]!.expenses).toBeGreaterThan(0);
  });
  test("an expense larger than the bucket takes only what is there", () => {
    const mm = withEvents([{ id: "e2", month: "2026-12", kind: "expense", bucketId: "emergency", amount: 99999, label: "x" }]);
    const [, , mid] = step(mm, startState(mm), planSpare(mm), "2026-12");
    expect(mid.bal.emergency).toBe(0);
  });
  test("a one-off income joins that month's free cash", () => {
    const mm = withEvents([{ id: "i1", month: "2026-12", kind: "income", bucketId: null, amount: 500, label: "bonus" }]);
    const a = step(mm, startState(mm), planSpare(mm), "2026-12")[1], b = step(m, startState(m), planSpare(m), "2026-12")[1];
    const sum = (x: Record<string, number>) => Object.values(x).reduce((s, v) => s + v, 0);
    expect(sum(a.to) - sum(b.to)).toBeCloseTo(500, 2);
  });
});

describe("monthly check-in", () => {
  const typedFor = (t: Record<string, string>, done: Checkin[] = [], key = "2026-11") => effective(m, done, key, t);
  const toValues = (e: ReturnType<typeof effective>): Values => ({ balances: e.v.balances as Record<string, number>, debts: e.v.debts, due: e.v.due });
  const mk = (month: string, e: ReturnType<typeof effective>, prev: Checkin[]): Checkin => {
    const r = compute(m, prev, month, toValues(e));
    return { schema: 2, month, savedAt: new Date().toISOString(), done: true, note: "", in: toValues(e), assumed: e.assumed, avail: r.newMoney, alloc: r.a.to, payoffs: r.a.payoffs, after: r.after, nw: r.nw, market: 0, ticks: [] };
  };

  test("first month starts from the starting figures and moves nothing", () => {
    const e = typedFor({});
    expect(e.v.balances.float).toBe(3000);
    const r = compute(m, [], "2026-11", toValues(e));
    expect(r.newMoney).toBe(0);
    expect(r.moved).toBe(0);
    expect(transfers(m, r)).toEqual([]);
  });

  test("a later month requires the current account and expects the plan's figure", () => {
    const first = mk("2026-11", typedFor({}), []);
    const e = typedFor({}, [first], "2026-12");
    expect(e.v.balances.float).toBeNull();
    expect(e.e.balances.float).toBeCloseTo(4000, 1);
  });

  test("with a full buffer the transfers follow the waterfall and sum to what leaves the account", () => {
    const first = mk("2026-11", typedFor({}), []);
    const e = typedFor({ "b:float": "4000" }, [first], "2026-12");
    const r = compute(m, [first], "2026-12", toValues(e));
    const t = transfers(m, r);
    expect(t[0].id).toBe("m_emergency");
    expect(t.reduce((s, x) => s + x.amount, 0)).toBeCloseTo(r.moved, 2);
    expect(r.moved).toBeCloseTo(1000, 2);
    expect(r.after.balances.float).toBeCloseTo(3000, 2);
    expect(verdict(m, [first], "2026-12", r, null).headline).toMatch(/^Move £1,000\.00 in 1 transfer/);
  });

  test("the verdict uses the plan's currency symbol", () => {
    setCurrency("$");
    try {
      const first = mk("2026-11", typedFor({}), []);
      const r = compute(m, [first], "2026-12", toValues(typedFor({ "b:float": "4000" }, [first], "2026-12")));
      expect(verdict(m, [first], "2026-12", r, null).headline).toMatch(/^Move \$1,000\.00/);
    } finally { setCurrency("£"); }
  });

  test("spending shows up as a lower balance and the same rules refill it", () => {
    const first = mk("2026-11", typedFor({}), []);
    const e = typedFor({ "b:float": "4000", "b:emergency": "500" }, [first], "2027-03");
    const r = compute(m, [first], "2027-03", toValues(e));
    expect(r.a.to.emergency).toBeCloseTo(1000, 1);          // the emergency fund is refilled before anything else
    expect(r.after.balances.emergency).toBeCloseTo(1500, 1);
  });

  test("future months roll forward from the plan", () => {
    const first = mk("2026-11", typedFor({}), []);
    const e1 = expectedFor(m, [first], "2026-12"), e4 = expectedFor(m, [first], "2027-03");
    expect(e4.balances.emergency).toBeGreaterThan(e1.balances.emergency);
  });

  test("overspending against the plan is flagged in the verdict", () => {
    const first = mk("2026-11", typedFor({}), []);
    const e = typedFor({ "b:float": "3500" }, [first], "2026-12");
    const r = compute(m, [first], "2026-12", toValues(e));
    expect(verdict(m, [first], "2026-12", r, 900).lines.join(" ")).toMatch(/more than the £500 you planned/);
    expect(verdict(m, [first], "2026-12", r, 550).lines.join(" ")).not.toMatch(/planned/);
  });
});

describe("helpers", () => {
  test("month keys", () => {
    expect(keyOf(idx("2026-12") + 1)).toBe("2027-01");
    expect(isMonthKey("2026-13")).toBe(false);
    expect(isMonthKey("2026-02")).toBe(true);
  });
  test("payday: a fixed day, clamped to the month, or the last working day", () => {
    expect(paydayOf("2026-11", 15).getDate()).toBe(15);
    expect(paydayOf("2027-02", 31).getDate()).toBe(28);
    expect(paydayOf("2026-11", 0).getDate()).toBe(30);   // Monday
    expect(paydayOf("2026-08", 0).getDate()).toBe(31);   // Monday
    expect(paydayOf("2026-05", 0).getDate()).toBe(29);   // 31st is a Sunday, 30th Saturday: Friday 29th
  });
  test("EPS is a pennies-scale tolerance", () => { expect(EPS).toBeLessThan(0.01); });
});

import { describe, expect, test } from "bun:test";
import { buildModel, limitOf, startState } from "../src/shared/model.ts";
import { moveBucket } from "../src/shared/order.ts";
import { defaultPlan } from "../src/shared/templates.ts";
import type { Bucket } from "../src/shared/model.ts";
import { validatePlan } from "../src/shared/plan.ts";

// float 1, emergency 3, goals 5, freedom 5
const base = defaultPlan().buckets;
const view = (b: Bucket[]) => b.map((x) => `${x.id}:${x.tier}`);

describe("reordering buckets", () => {
  test("moving a bucket up renumbers priorities and keeps shared ones shared", () => {
    expect(view(moveBucket(base, "emergency", 0))).toEqual(["emergency:1", "float:2", "goals:3", "freedom:3"]);
  });
  test("leaving a shared priority gives the bucket its own", () => {
    expect(view(moveBucket(base, "freedom", 1))).toEqual(["float:1", "freedom:2", "emergency:3", "goals:4"]);
  });
  test("dropping between two that share a priority joins them", () => {
    expect(view(moveBucket(base, "emergency", 2))).toEqual(["float:1", "goals:2", "emergency:2", "freedom:2"]);
  });
  test("dropping a bucket where it already is changes nothing", () => {
    expect(moveBucket(base, "freedom", 3)).toBe(base);
  });
  test("archived buckets stay archived and the result is a valid plan", () => {
    const plan = defaultPlan();
    plan.buckets[2] = { ...plan.buckets[2]!, archived: true };
    const out = moveBucket(plan.buckets, "freedom", 0);
    expect(out.at(-1)).toMatchObject({ id: "goals", archived: true });
    expect(typeof validatePlan({ ...plan, buckets: out })).toBe("object");
  });
});

describe("the limit shown on a bucket", () => {
  test("stays at the real limit when the bucket holds more than it", () => {
    const m = buildModel(defaultPlan()), st = startState(m);
    st.bal.goals = 9000;
    expect(limitOf(m, st, m.buckets.find((b) => b.id === "goals")!)).toBe(5000);
    expect(limitOf(m, st, m.buckets.find((b) => b.id === "freedom")!)).toBeNull();
  });
});

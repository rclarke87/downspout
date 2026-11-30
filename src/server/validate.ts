import { isMonthKey, type Checkin } from "../shared/model.ts";

const MAX = 1e9;
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && Math.abs(x) < MAX;
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const KEY = /^[A-Za-z0-9_-]{1,24}$/;

function record(o: unknown, where: string, max = 60): Record<string, number> | string {
  if (!isObj(o)) return `${where} must be an object`;
  const entries = Object.entries(o);
  if (entries.length > max) return `${where} has too many entries`;
  const out: Record<string, number> = {};
  for (const [k, v] of entries) {
    if (!KEY.test(k)) return `${where} has a bad key`;
    if (!isNum(v)) return `${where}.${k} must be a finite number`;
    out[k] = v;
  }
  return out;
}
const strings = (a: unknown, where: string, max: number): string[] | string => {
  if (!Array.isArray(a) || a.length > max || a.some((s) => typeof s !== "string" || s.length > 40)) return `${where} must be a short list of short strings`;
  return a as string[];
};

/** Validate and sanitise a check-in document. Returns a clean copy containing only known fields, or an error string. */
export function validateCheckin(x: unknown): Checkin | string {
  if (!isObj(x)) return "check-in must be an object";
  if (x.schema !== 2) return "check-in must have schema 2";
  if (!isMonthKey(x.month)) return "month must look like 2026-11";
  if (typeof x.done !== "boolean") return "done must be true or false";
  if (typeof x.savedAt !== "string" || x.savedAt.length > 40 || Number.isNaN(Date.parse(x.savedAt))) return "savedAt must be an ISO date";
  if (typeof x.note !== "string" || x.note.length > 500) return "note must be text up to 500 characters";
  if (!isObj(x.in)) return "in must be an object";
  const inB = record(x.in.balances, "in.balances"); if (typeof inB === "string") return inB;
  const inD = record(x.in.debts, "in.debts", 20); if (typeof inD === "string") return inD;
  if (!isNum(x.in.due)) return "in.due must be a number";
  if (x.in.spent !== undefined && x.in.spent !== null && !isNum(x.in.spent)) return "in.spent must be a number";
  if (!isObj(x.after)) return "after must be an object";
  const aB = record(x.after.balances, "after.balances"); if (typeof aB === "string") return aB;
  const aD = record(x.after.debts, "after.debts", 20); if (typeof aD === "string") return aD;
  if (!isNum(x.after.due)) return "after.due must be a number";
  const alloc = record(x.alloc, "alloc"); if (typeof alloc === "string") return alloc;
  const payoffs = record(x.payoffs, "payoffs", 20); if (typeof payoffs === "string") return payoffs;
  if (!isNum(x.avail)) return "avail must be a number";
  if (!isNum(x.nw)) return "nw must be a number";
  if (!isNum(x.market)) return "market must be a number";
  const assumed = strings(x.assumed, "assumed", 80); if (typeof assumed === "string") return assumed;
  const ticks = strings(x.ticks, "ticks", 80); if (typeof ticks === "string") return ticks;
  return {
    schema: 2, month: x.month, savedAt: x.savedAt, done: x.done, note: x.note,
    in: { balances: inB, debts: inD, due: x.in.due, ...(typeof x.in.spent === "number" ? { spent: x.in.spent } : {}) },
    assumed, avail: x.avail, alloc, payoffs, after: { balances: aB, debts: aD, due: x.after.due }, nw: x.nw, market: x.market, ticks,
  };
}

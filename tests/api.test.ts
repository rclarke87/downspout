import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TIP_AFTER_CHECKINS, createServer, exportCsv, tipDue, tipNext } from "../src/server/index.ts";
import { buildModel, compute, effective, type Checkin, type Plan, type Values } from "../src/shared/model.ts";
import { defaultPlan } from "../src/shared/templates.ts";

const TOKEN = "test-token-123";
let dir: string, base: string, stop: () => void;
const auth = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
const get = async (path: string) => (await fetch(`${base}${path}`, { headers: auth })).json() as Promise<any>;
const put = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "PUT", headers: auth, body: JSON.stringify(body) });

function sampleCheckin(month = "2026-11", note = "first", plan: Plan = defaultPlan()): Checkin {
  const m = buildModel(plan), e = effective(m, [], month, {});
  const v: Values = { balances: e.v.balances as Record<string, number>, debts: e.v.debts, due: e.v.due };
  const r = compute(m, [], month, v);
  return { schema: 2, month, savedAt: new Date().toISOString(), done: true, note, in: v, assumed: e.assumed, avail: r.newMoney, alloc: r.a.to, payoffs: r.a.payoffs, after: r.after, nw: r.nw, market: 0, ticks: [] };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ds-"));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "index.html"), "<h1>hi</h1>");
  writeFileSync(join(dir, "secret.txt"), "nope");
  const s = createServer({ port: 0, dataDir: join(dir, "data"), distDir: join(dir, "dist"), token: TOKEN, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${s.server.port}`;
  stop = s.stop;
});
afterAll(() => { stop(); rmSync(dir, { recursive: true, force: true }); });

describe("bearer token and static files", () => {
  test("health is public, the API is not", async () => {
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/api/state`)).status).toBe(401);
    expect((await fetch(`${base}/api/state`, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(`${base}/api/state`, { headers: auth })).status).toBe(200);
  });
  test("serves the page with security headers and blocks path traversal", async () => {
    const r = await fetch(`${base}/`);
    expect(await r.text()).toContain("hi");
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect((await fetch(`${base}/..%2fsecret.txt`)).status).toBe(404);
    expect((await fetch(`${base}/%2e%2e/secret.txt`)).status).toBe(404);
  });
});

describe("password login", () => {
  let b: string, stop2: () => void, cookie = "";
  const json = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${b}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const cookieOf = (r: Response) => (r.headers.get("set-cookie") ?? "").split(";")[0]!;
  beforeAll(() => {
    const s = createServer({ port: 0, dataDir: join(dir, "pw"), distDir: join(dir, "dist"), hostname: "127.0.0.1" });
    b = `http://127.0.0.1:${s.server.port}`; stop2 = s.stop;
  });
  afterAll(() => stop2());

  test("a fresh server asks for a password and refuses the API", async () => {
    const st = await (await fetch(`${b}/api/auth/status`)).json() as any;
    expect(st).toMatchObject({ passwordSet: false, authed: false, insecure: false });
    expect((await fetch(`${b}/api/state`)).status).toBe(401);
  });
  test("a weak password is refused, a good one signs you in with a hardened cookie", async () => {
    expect((await json("/api/auth/setup", { password: "short" })).status).toBe(400);
    const r = await json("/api/auth/setup", { password: "correct horse battery" });
    expect(r.status).toBe(200);
    const sc = r.headers.get("set-cookie")!;
    expect(sc).toContain("HttpOnly"); expect(sc).toContain("SameSite=Strict");
    cookie = cookieOf(r);
    expect((await fetch(`${b}/api/state`, { headers: { cookie } })).status).toBe(200);
  });
  test("setup can only happen once", async () => {
    expect((await json("/api/auth/setup", { password: "another good password" })).status).toBe(409);
  });
  test("the first state has no plan, so the app shows onboarding", async () => {
    const st = await (await fetch(`${b}/api/state`, { headers: { cookie } })).json() as any;
    expect(st.plan).toBeNull();
  });
  test("wrong password is refused; the right one logs in", async () => {
    expect((await json("/api/auth/login", { password: "nope nope nope" })).status).toBe(401);
    const r = await json("/api/auth/login", { password: "correct horse battery" });
    expect(r.status).toBe(200);
    expect(cookieOf(r)).toContain("ds_session=");
  });
  test("a cross-site write is refused even with a valid session", async () => {
    const r = await fetch(`${b}/api/plan`, { method: "PUT", headers: { cookie, origin: "https://evil.example", "Content-Type": "application/json" }, body: JSON.stringify(defaultPlan()) });
    expect(r.status).toBe(403);
    const ok = await fetch(`${b}/api/plan`, { method: "PUT", headers: { cookie, origin: b, "Content-Type": "application/json" }, body: JSON.stringify(defaultPlan()) });
    expect(ok.status).toBe(200);
  });
  test("logout ends the session", async () => {
    const r = await json("/api/auth/login", { password: "correct horse battery" });
    const c = cookieOf(r);
    expect((await fetch(`${b}/api/state`, { headers: { cookie: c } })).status).toBe(200);
    await json("/api/auth/logout", {}, { cookie: c });
    expect((await fetch(`${b}/api/state`, { headers: { cookie: c } })).status).toBe(401);
  });
  test("changing the password needs the current one and signs everyone out", async () => {
    expect((await json("/api/auth/password", { current: "wrong", password: "a brand new password" }, { cookie })).status).toBe(403);
    const r = await json("/api/auth/password", { current: "correct horse battery", password: "a brand new password" }, { cookie });
    expect(r.status).toBe(200);
    expect((await fetch(`${b}/api/state`, { headers: { cookie } })).status).toBe(401);       // the old session is gone
    expect((await fetch(`${b}/api/state`, { headers: { cookie: cookieOf(r) } })).status).toBe(200); // the new one works
    expect((await json("/api/auth/login", { password: "correct horse battery" })).status).toBe(401);
    expect((await json("/api/auth/login", { password: "a brand new password" })).status).toBe(200);
  });
  test("ten wrong passwords lock the address out for a while", async () => {
    const s = createServer({ port: 0, dataDir: join(dir, "rl"), distDir: join(dir, "dist"), password: "seeded password ok", hostname: "127.0.0.1" });
    const u = `http://127.0.0.1:${s.server.port}`;
    const bad = () => fetch(`${u}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "wrong wrong wrong" }) });
    for (let i = 0; i < 10; i++) expect((await bad()).status).toBe(401);
    expect((await bad()).status).toBe(429);
    const good = await fetch(`${u}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "seeded password ok" }) });
    expect(good.status).toBe(429); // even the right password waits out the lock
    s.stop();
  });
  test("DOWNSPOUT_PASSWORD seeds the password on first start only", async () => {
    const d = join(dir, "seed");
    const s1 = createServer({ port: 0, dataDir: d, distDir: join(dir, "dist"), password: "seeded password ok", hostname: "127.0.0.1" });
    const u1 = `http://127.0.0.1:${s1.server.port}`;
    expect(((await (await fetch(`${u1}/api/auth/status`)).json()) as any).passwordSet).toBe(true);
    s1.stop();
    const s2 = createServer({ port: 0, dataDir: d, distDir: join(dir, "dist"), password: "a different one entirely", hostname: "127.0.0.1" });
    const u2 = `http://127.0.0.1:${s2.server.port}`;
    const login = (p: string) => fetch(`${u2}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: p }) });
    expect((await login("a different one entirely")).status).toBe(401);
    expect((await login("seeded password ok")).status).toBe(200);
    s2.stop();
  });
  test("insecure mode skips authentication (development only)", async () => {
    const s = createServer({ port: 0, dataDir: join(dir, "insec"), distDir: join(dir, "dist"), insecure: true, hostname: "127.0.0.1" });
    expect((await fetch(`http://127.0.0.1:${s.server.port}/api/state`)).status).toBe(200);
    s.stop();
  });
});

describe("the plan", () => {
  test("a fresh database has no plan until onboarding saves one", async () => {
    expect((await get("/api/state")).plan).toBeNull();
    expect((await put("/api/plan", defaultPlan())).status).toBe(200);
    const st = await get("/api/state");
    expect(st.plan.buckets.map((b: { id: string }) => b.id)).toEqual(["float", "emergency", "goals", "freedom"]);
    expect(st.plan.config.currency).toBe("£");
    expect(st.checkins).toEqual([]);
  });

  test("buckets can be added, changed and removed", async () => {
    const plan: Plan = (await get("/api/state")).plan;
    plan.buckets.push({ id: "holiday", name: "Holiday", kind: "pot", color: 5, tier: 3, weight: 2, thresholds: [{ kind: "amount", amount: 1500 }], monthlyCap: 100, countsToRunway: false, debtId: null, market: false, startBalance: 0, archived: false });
    plan.buckets.find((b) => b.id === "goals")!.thresholds = [{ kind: "amount", amount: 12000 }];
    expect((await put("/api/plan", plan)).status).toBe(200);
    const st = await get("/api/state");
    expect(st.plan.buckets.map((b: { id: string }) => b.id)).toContain("holiday");
    expect(st.plan.buckets.find((b: { id: string }) => b.id === "goals").thresholds[0].amount).toBe(12000);
    plan.buckets = plan.buckets.filter((b) => b.id !== "holiday");
    expect((await put("/api/plan", plan)).status).toBe(200);
    expect((await get("/api/state")).plan.buckets.some((b: { id: string }) => b.id === "holiday")).toBe(false);
  });

  test("invalid plans are rejected with a reason", async () => {
    const good: Plan = (await get("/api/state")).plan;
    const bad = (mut: (p: Plan) => void) => { const p = structuredClone(good); mut(p); return put("/api/plan", p); };
    expect((await bad((p) => { p.buckets = p.buckets.filter((b) => b.kind !== "float"); })).status).toBe(400);
    expect((await bad((p) => { p.buckets[1].thresholds = [{ kind: "debt", debtId: "nope" }]; })).status).toBe(400);
    expect((await bad((p) => { p.buckets[2].id = p.buckets[1].id; })).status).toBe(400);
    expect((await bad((p) => { p.buckets[1].tier = 0; })).status).toBe(400);
    expect((await bad((p) => { p.buckets[1].weight = 0; })).status).toBe(400);
    expect((await bad((p) => { p.config.pay = -1; })).status).toBe(400);
    expect((await bad((p) => { p.config.currency = ""; })).status).toBe(400);
    expect((await bad((p) => { p.config.payday = 40; })).status).toBe(400);
    expect((await bad((p) => { (p.buckets[1] as { thresholds: unknown }).thresholds = [{ kind: "wat" }]; })).status).toBe(400);
    expect((await bad((p) => { p.events.push({ id: "e", month: "2027-01", kind: "expense", bucketId: "ghost", amount: 5, label: "" }); })).status).toBe(400);
    expect((await put("/api/plan", "not json")).status).toBe(400);
  });
});

describe("check-ins", () => {
  test("round trip: save, read, replace, delete", async () => {
    expect((await put("/api/checkins/2026-11", sampleCheckin())).status).toBe(200);
    let st = await get("/api/state");
    expect(st.checkins.length).toBe(1);
    expect(st.checkins[0].note).toBe("first");
    await put("/api/checkins/2026-11", sampleCheckin("2026-11", "second"));
    st = await get("/api/state");
    expect(st.checkins.length).toBe(1);
    expect(st.checkins[0].note).toBe("second");
  });

  test("rejects bad documents", async () => {
    expect((await put("/api/checkins/2026-11", { ...sampleCheckin(), nw: "lots" })).status).toBe(400);
    expect((await put("/api/checkins/2026-11", { ...sampleCheckin(), schema: 1 })).status).toBe(400);
    expect((await put("/api/checkins/2026-11", sampleCheckin("2026-12"))).status).toBe(400);
    expect((await put("/api/checkins/not-a-month", {})).status).toBe(400);
    const c = sampleCheckin(); (c.after.balances as Record<string, unknown>)["bad key!"] = 1;
    expect((await put("/api/checkins/2026-11", c)).status).toBe(400);
    expect((await fetch(`${base}/api/checkins/2026-11`, { method: "PUT", headers: auth, body: "not json" })).status).toBe(400);
  });

  test("a bucket that saved check-ins use cannot be deleted, only archived", async () => {
    const plan: Plan = (await get("/api/state")).plan;
    const without = { ...plan, buckets: plan.buckets.filter((b) => b.id !== "freedom") };
    const r = await put("/api/plan", without);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toContain("freedom");
    const archived = { ...plan, buckets: plan.buckets.map((b) => (b.id === "freedom" ? { ...b, archived: true } : b)) };
    expect((await put("/api/plan", archived)).status).toBe(200);
    expect((await put("/api/plan", plan)).status).toBe(200); // restore
  });

  test("delete needs an existing month", async () => {
    expect((await fetch(`${base}/api/checkins/2026-11`, { method: "DELETE", headers: auth })).status).toBe(200);
    expect((await fetch(`${base}/api/checkins/2026-11`, { method: "DELETE", headers: auth })).status).toBe(404);
  });
});

describe("the tip jar", () => {
  test("it waits for the third confirmed check-in, then asks at most every 60 days", () => {
    const now = Date.UTC(2027, 0, 1);
    expect(tipDue(true, TIP_AFTER_CHECKINS - 1, null, now)).toBe(false);
    expect(tipDue(true, TIP_AFTER_CHECKINS, null, now)).toBe(true);
    const later = tipNext("later", now)!;
    expect(tipDue(true, 10, later, now + 59 * 86_400_000)).toBe(false);
    expect(tipDue(true, 10, later, now + 61 * 86_400_000)).toBe(true);
    expect(tipDue(true, 10, tipNext("thanks", now)!, now + 300 * 86_400_000)).toBe(false);
  });
  test("'never' is permanent and the whole feature can be switched off", () => {
    expect(tipDue(true, 99, tipNext("never", 0)!, Date.now() + 9e12)).toBe(false);
    expect(tipDue(false, 99, null)).toBe(false);
    expect(tipNext("nonsense")).toBeNull();
  });
  test("the server reports it in state and remembers the answer", async () => {
    for (const mo of ["2026-11", "2026-12", "2027-01"]) await put("/api/checkins/" + mo, sampleCheckin(mo));
    expect((await get("/api/state")).tip).toMatchObject({ due: true, url: "https://ko-fi.com/spinstatedev" });
    expect((await fetch(`${base}/api/tip`, { method: "POST", headers: auth, body: JSON.stringify({ action: "later" }) })).status).toBe(200);
    expect((await get("/api/state")).tip.due).toBe(false);
    expect((await fetch(`${base}/api/tip`, { method: "POST", headers: auth, body: JSON.stringify({ action: "bogus" }) })).status).toBe(400);
    for (const mo of ["2026-11", "2026-12", "2027-01"]) await fetch(`${base}/api/checkins/${mo}`, { method: "DELETE", headers: auth });
  });
  test("DOWNSPOUT_TIP=off never shows it", async () => {
    const s = createServer({ port: 0, dataDir: join(dir, "notip"), distDir: join(dir, "dist"), insecure: true, tip: false, hostname: "127.0.0.1" });
    const u = `http://127.0.0.1:${s.server.port}`;
    for (const mo of ["2026-11", "2026-12", "2027-01"]) await fetch(`${u}/api/checkins/${mo}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sampleCheckin(mo)) });
    expect(((await (await fetch(`${u}/api/state`)).json()) as any).tip.due).toBe(false);
    s.stop();
  });
});

describe("export, restore and CSV", () => {
  test("export then restore into the same server gives back the same plan and data", async () => {
    await put("/api/checkins/2026-11", sampleCheckin("2026-11", "=cmd|x"));
    const backup = await (await fetch(`${base}/api/export.json`, { headers: auth })).json() as { version: number; plan: Plan; checkins: Checkin[] };
    expect(backup.version).toBe(2);
    await fetch(`${base}/api/checkins/2026-11`, { method: "DELETE", headers: auth });
    const r = await fetch(`${base}/api/import`, { method: "POST", headers: auth, body: JSON.stringify(backup) });
    expect(r.status).toBe(200);
    const st = await get("/api/state");
    expect(st.checkins.map((c: Checkin) => c.month)).toEqual(["2026-11"]);
    expect(st.plan.buckets.length).toBe(backup.plan.buckets.length);
  });
  test("CSV has a column per bucket, neutralises formula injection and quotes commas", () => {
    const csv = exportCsv([sampleCheckin("2026-11", '=HYPERLINK("x"), hi')], defaultPlan());
    const head = csv.split("\n")[0];
    expect(head).toContain("net_worth");
    expect(head).toContain("Emergency fund");
    expect(head).toContain("spent");
    expect(csv).toContain(`"'=HYPERLINK(""x""), hi"`);
  });
  test("a bad import is rejected and leaves data untouched", async () => {
    expect((await fetch(`${base}/api/import`, { method: "POST", headers: auth, body: JSON.stringify({ version: 2, plan: defaultPlan(), checkins: [{ month: "bad" }] }) })).status).toBe(400);
    expect((await fetch(`${base}/api/import`, { method: "POST", headers: auth, body: JSON.stringify({ version: 1, checkins: [] }) })).status).toBe(400);
    expect((await get("/api/state")).checkins.length).toBe(1);
  });
});

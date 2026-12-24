/**
 * Browser UI. The money rules live in ../shared/model.ts; this file is rendering and I/O only.
 * DOM is built with string templates, so every value that came from the user or the server goes
 * through esc() before it is placed in HTML.
 */
import * as M from "../shared/model.ts";
import type { Bucket, Checkin, Model, Plan, Sim, State, Threshold } from "../shared/model.ts";
import { isSlug, validatePlan } from "../shared/plan.ts";
import { moveBucket } from "../shared/order.ts";
import { defaultPlan, planFromAnswers, type Answers } from "../shared/templates.ts";
import { runOnboarding } from "./onboarding.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
const $ = (id: string): any => document.getElementById(id);
const money = (n: number): string => (n < -0.5 ? "−" : "") + M.currency() + Math.abs(Math.round(n)).toLocaleString("en-GB");
const money2 = (n: number): string => (n < -0.005 ? "−" : "") + M.currency() + Math.abs(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s: unknown): string => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
const num = M.parseNum;
const { idx, keyOf, lbl, lblS } = M;
const cv = (i: number): string => `--c${((i % M.PALETTE_SIZE) + M.PALETTE_SIZE) % M.PALETTE_SIZE}`;
const COLOR_NAMES = ["Blue", "Orange", "Aqua", "Yellow", "Pink", "Green", "Violet", "Red"];

const now = new Date(), nowKey = M.monthKey(now);
const MAXK = 60;
const TABS = ["checkin", "progress", "forecast", "buckets", "settings"];

/* ---------- state ---------- */
let plan: Plan = defaultPlan();
let hasPlan = false;                // false until the server has a plan (first run = onboarding)
let tipInfo: { due: boolean; url: string } = { due: false, url: "" };
let model: Model = M.buildModel(plan);
let all: Checkin[] = [];            // every saved month, drafts included
let done: Checkin[] = [];           // confirmed months only: what the model plans from
let planSim: Sim, fcSim: Sim;
let planBase = nowKey, fcBase = nowKey;
let tab = "checkin", fcK = 6, fcTimer: any = null, pendingDelete: string | null = null, saving = false;
let loadState: "start" | "ok" | "error" = "start";
let restoreData: any = null;
const F = { month: nowKey, v: {} as Record<string, string>, spent: "", note: "", ticks: new Set<string>(), touched: false };

/* ---------- api ---------- */
async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body) headers["Content-Type"] = "application/json";
  const r = await fetch(path, { ...init, headers });
  if (r.status === 401) { void boot(); throw new Error("unauthorised"); }
  if (!r.ok) { const j: any = await r.json().catch(() => ({})); throw new Error(j.error || r.statusText); }
  return r;
}
async function download(path: string, name: string) {
  const r = await api(path), blob = await r.blob(), a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ---------- income and costs (Settings tab) ---------- */
type NumCfg = "pay" | "needs" | "spend" | "annual";
const INCOME_FIELDS: { id: NumCfg; l: string; n: string }[] = [
  { id: "pay", l: "Take-home pay per month", n: "After tax and pension. A typical month." },
  { id: "needs", l: "Essential costs per month", n: "Housing, bills, food, transport: the things you cannot skip." },
  { id: "spend", l: "Spending money per month", n: "Everything non-essential. Set aside, not tracked." },
  { id: "annual", l: "Yearly bills, set aside per month", n: "Optional. Insurance, car tax, gifts: a twelfth of the yearly total." },
];
const PAYDAY_OPTIONS: [number, string][] = [[0, "Last working day"], ...Array.from({ length: 31 }, (_, i): [number, string] => [i + 1, `Day ${i + 1}`])];
$("figs").innerHTML = `<div class="fgroup"><h2>Income and costs</h2>${INCOME_FIELDS.map((f) =>
  `<div class="field"><label for="s_${f.id}">${esc(f.l)}</label><input id="s_${f.id}" type="number" step="any" min="0" inputmode="decimal"><small>${esc(f.n)}</small></div>`).join("")}
  <div class="field"><label for="s_currency">Currency symbol</label><input id="s_currency" type="text" maxlength="4"><small>Shown next to every amount. It does not convert anything.</small></div>
  <div class="field"><label for="s_payday">Payday</label><select id="s_payday">${PAYDAY_OPTIONS.map(([d, l]) => `<option value="${d}">${l}</option>`).join("")}</select><small>Used for the check-in reminder text only.</small></div></div>`;
function fillIncome() {
  for (const f of INCOME_FIELDS) $("s_" + f.id).value = plan.config[f.id];
  $("s_currency").value = plan.config.currency; $("s_payday").value = String(plan.config.payday);
}
function readIncome() {
  for (const f of INCOME_FIELDS) { const x = parseFloat($("s_" + f.id).value); if (Number.isFinite(x) && x >= 0) plan.config[f.id] = x; }
  const c = String($("s_currency").value).trim(); if (c) plan.config.currency = c.slice(0, 4);
  plan.config.payday = Number($("s_payday").value) || 0;
  rebuild();
}
function rebuild() {
  M.setCurrency(plan.config.currency);
  model = M.buildModel(plan);
  const st0 = M.startState(model);
  $("essNow").textContent = `Monthly essentials today: ${money2(M.essentials(model, st0))} (essential costs plus debt minimums). Free to put to work each payday: ${money2(M.planSpare(model))}.`;
}

/* ---------- saving the plan ---------- */
let planTimer: any = null, planDirty = false, planBusy = false;
function setPlanStatus(text: string, bad = false) { const el = $("planStatus"); if (el) { el.textContent = text; el.style.color = bad ? "var(--warn)" : ""; } }
function queuePlanSave() { planDirty = true; setPlanStatus("Unsaved changes…"); clearTimeout(planTimer); planTimer = setTimeout(flushPlan, 700); }
async function flushPlan() {
  if (planBusy || !planDirty) return;
  const v = validatePlan(plan);
  $("planError").textContent = typeof v === "string" ? v : "";
  if (typeof v === "string") { setPlanStatus("Not saved", true); return; }
  planBusy = true; planDirty = false;
  try { await api("/api/plan", { method: "PUT", body: JSON.stringify(v) }); setPlanStatus("All changes saved"); $("planError").textContent = ""; }
  catch (e: any) { setPlanStatus("Not saved", true); $("planError").textContent = e.message; }
  planBusy = false; if (planDirty) flushPlan();
}

/* ---------- derived model ---------- */
const nw = (s: State) => M.netWorth(model, s);
const existing = (key: string) => all.find((c) => c.month === key) || null;
const prevOf = (key: string) => { let p: Checkin | null = null; for (const k of done) if (k.month < key) p = k; return p; };
const fbk = (): Bucket => M.floatBucket(model)!;

function recompute() {
  done = all.filter((c) => c.done).sort((a, b) => (a.month < b.month ? -1 : 1));
  const first = done[0], last = done[done.length - 1];
  planBase = first ? first.month : nowKey;
  planSim = M.runSim(model, first ? M.stateFromAfter(model, first.after) : M.startState(model), M.planSpare(model), planBase);
  fcBase = last ? last.month : nowKey;
  const ov = num($("fc_spare").value);
  fcSim = M.runSim(model, last ? M.stateFromAfter(model, last.after) : M.startState(model), ov !== null ? ov : M.planSpare(model), fcBase);
}

/* ---------- check-in ---------- */
function formRows(): { key: string; label: string; hint: string }[] {
  const rows = model.buckets.map((b) => ({
    key: "b:" + b.id, label: b.name,
    hint: b.kind === "float" ? "Balance just after payday, once your regular bills have gone out" : b.debtId ? `Saved towards ${plan.debts.find((d) => d.id === b.debtId)?.name ?? "a debt"}` : b.market ? "Market value today" : "Balance now",
  }));
  const debts = model.debts.map((d) => ({ key: "d:" + d.id, label: `${d.name} balance`, hint: "From the lender's app" }));
  return [...rows, ...debts, { key: "due", label: "Still to leave before payday", hint: "Normally the next debt payments. Not counted in your buffer." }];
}
function goMonth(key: string) { F.month = key; seedForm(); }
function seedForm() {
  const ex = existing(F.month);
  F.v = {}; F.spent = ""; F.note = ""; F.ticks = new Set();
  if (ex) {
    for (const [k, val] of Object.entries(ex.in.balances)) if (!(ex.assumed || []).includes("b:" + k)) F.v["b:" + k] = String(val);
    for (const [k, val] of Object.entries(ex.in.debts)) if (!(ex.assumed || []).includes("d:" + k)) F.v["d:" + k] = String(val);
    if (!(ex.assumed || []).includes("due")) F.v.due = String(ex.in.due);
    F.spent = ex.in.spent != null ? String(ex.in.spent) : ""; F.note = ex.note || ""; F.ticks = new Set(ex.ticks || []);
  }
  F.touched = false;
  renderForm();
}
function renderForm() {
  const e = M.expectedFor(model, done, F.month);
  $("ci_month").value = F.month;
  $("ciForm").innerHTML = formRows().map((f) => {
    let exv: number | undefined;
    if (f.key === "due") exv = e.due; else if (f.key.startsWith("b:")) exv = e.balances[f.key.slice(2)]; else exv = e.debts[f.key.slice(2)];
    const ph = exv != null ? (Math.round(exv * 100) / 100).toFixed(2) : "";
    const req = f.key === "b:" + fbk().id && e.curGuess;
    const id = "ci_" + f.key.replace(":", "_");
    return `<div class="frow"><label for="${id}">${esc(f.label)}</label><input id="${id}" data-k="${esc(f.key)}" type="number" step="0.01" inputmode="decimal" placeholder="${req ? "type it in" : ph}" value="${esc(F.v[f.key] ?? "")}"><span class="hint">${esc(f.hint)}</span><span class="st" id="st_${id}"></span></div>`;
  }).join("");
  $("ci_spent").value = F.spent; $("ci_note").value = F.note;
  renderCheckin();
}
function statusText(key: string, ef: M.Effective): { text: string; cls: string } {
  const t = num(F.v[key]), e = ef.e;
  const exv = key === "due" ? e.due : key.startsWith("b:") ? e.balances[key.slice(2)] : e.debts[key.slice(2)];
  if (key === "b:" + fbk().id) {
    if (t === null) return { text: e.curGuess ? "Required. Plan expects about " + money2(exv ?? 0) : "Using " + money2(exv ?? 0) + " until you type it", cls: e.curGuess ? "assumed" : "" };
    return { text: e.curGuess ? "Plan expected about " + money2(exv ?? 0) : "", cls: "" };
  }
  if (t === null) return { text: "Using " + money2(exv ?? 0) + (e.curGuess ? " (expected)" : " (your starting figure)"), cls: "assumed" };
  const d = t - (exv ?? 0);
  if (Math.abs(d) < 0.005) return { text: "Matches expected", cls: "" };
  const b = key.startsWith("b:") ? model.buckets.find((x) => x.id === key.slice(2)) : null;
  return { text: (b?.market ? "Market move " : d < 0 && b ? "Down " : "") + (d > 0 ? "+" : "−") + money2(Math.abs(d)) + (b?.market ? "" : " vs expected"), cls: "diff" };
}

function subFor(b: Bucket, status: M.BucketStatus, bal: number, target: number | null, cap: number | null): string {
  const of = target !== null ? ` of ${money2(target)}` : "";
  switch (status) {
    case "full": return `Full${target !== null ? " at " + money2(target) : ""}. Now ${money2(bal)}.`;
    case "filling": return `Now ${money2(bal)}${of}.`;
    case "limit": return `Monthly cap${cap !== null ? " " + money2(cap) : ""} reached. Now ${money2(bal)}${of}.`;
    case "sink": return `Now ${money2(bal)}. Takes whatever is left.`;
    default: return `Waits for the buckets above it.`;
  }
}

function renderCheckin() {
  const ef = M.effective(model, done, F.month, F.v);
  for (const f of formRows()) { const el = $("st_ci_" + f.key.replace(":", "_")); if (!el) continue; const s = statusText(f.key, ef); el.textContent = s.text; el.className = "st " + s.cls; }
  const ex = existing(F.month), prev = prevOf(F.month);
  const pay = M.paydayOf(F.month, plan.config.payday), t0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()), dd = Math.round((pay.getTime() - t0.getTime()) / 864e5);
  const payTxt = pay.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  const when = F.month === nowKey
    ? (dd > 0 ? `Payday is ${payTxt}, in ${dd} day${dd > 1 ? "s" : ""}. Check in after it, once your regular bills have gone out.` : dd === 0 ? "Payday is today. Check in once your regular bills have gone out." : `Payday was ${payTxt}. Check in once your regular bills have gone out.`)
    : F.month > nowKey ? "A future month. The boxes show what the plan expects. Edit and save to override."
    : "A past month. Edit and save to correct it; later months re-plan from it.";
  const chip = ex ? (ex.done ? `<span class="chip good">Done ${esc(new Date(ex.savedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short" }))}</span>` : `<span class="chip acc">Draft, transfers not confirmed</span>`)
    : (F.month <= nowKey ? '<span class="chip warn">Not saved yet</span>' : '<span class="chip mute">Planned</span>');
  $("ciBanner").innerHTML = `<strong>${esc(lbl(F.month))} check-in ${chip}</strong><span>${esc(when)}</span><span class="note">` +
    (prev ? `Boxes start from the plan, rolled forward from your ${esc(lbl(prev.month))} check-in. Leave one empty to assume the expected value. Type a lower number where you spent from a bucket.` : "No earlier confirmed check-in, so the boxes start from your starting figures (Buckets tab). Leave one empty to use it.") + ` Always type in ${esc(fbk().name)}.</span>`;
  $("ciStrip").innerHTML = all.length ? all.slice(-8).map((c) => `<button type="button" data-m="${c.month}" aria-pressed="${c.month === F.month}">${esc(lblS(c.month))}${c.done ? "" : " ✎"}</button>`).join("") : '<span class="note">No saved months yet</span>';

  const out = $("ciOut");
  const fid = fbk().id;
  if (ef.v.balances[fid] === null) {
    out.innerHTML = `<h2>2 · Move the money</h2><div class="empty"><span>Type in your ${esc(fbk().name)} balance and the moves appear here.</span><span class="note">Everything else defaults to what the plan expected, so a normal month needs one number and your debt balances.</span></div>`;
    return;
  }
  const v: M.Values = { balances: ef.v.balances as Record<string, number>, debts: ef.v.debts, due: ef.v.due };
  const R = M.compute(model, done, F.month, v), a = R.a, after = R.after;
  const row = (c: string, name: string, amt: number, verb: string, sub: string, bal: number, tgt: number | null) =>
    `<div class="mv" style="--c:var(${c})"><i></i><span class="n">${esc(name)}</span><span class="act${amt > 0.005 ? "" : " zero"}">${amt > 0.005 ? verb + " " + money2(amt) : "Nothing"}</span>` +
    (tgt ? `<span class="bar"><b style="width:${Math.max(0, Math.min(100, bal / tgt * 100))}%"></b></span>` : "") + `<span class="sub">${esc(sub)}</span></div>`;
  let rows = "";
  for (const b of model.buckets) {
    const to = a.to[b.id] ?? 0, info = a.info[b.id], status = M.statusOf(info, to);
    const bal = R.st.bal[b.id] ?? 0, target = M.targetOf(model, R.st, b);
    if (b.kind === "float") {
      rows += row(cv(b.color), `${b.tier} · ${b.name}`, to, "Keep", (status === "full" ? `Full: ${money2(bal)}${target !== null ? " of " + money2(target) : ""}. ` : `Building: ${money2(bal)}${target !== null ? " of " + money2(target) : ""}. Lower tiers wait until this is full. `) + (after.due > 0 ? money2(after.due) + " for debt payments is set aside on top, not counted." : ""), bal, target);
    } else rows += row(cv(b.color), `${b.tier} · ${b.name}`, to, "Move", subFor(b, status, bal, target, b.monthlyCap), bal, target);
  }
  const T = M.transfers(model, R), spentN = num(F.spent);
  const V = M.verdict(model, done, F.month, R, spentN);
  const allTicked = T.every((t) => F.ticks.has(t.id));
  let planChip = "";
  const first = done[0], pi = idx(F.month) - idx(planBase);
  if (first && pi >= 0 && pi <= M.HORIZON) {
    const pn = nw(planSim.st[pi]), diff = R.nw - pn;
    planChip = `<span class="chip ${diff >= -50 ? "good" : "warn"}">${Math.abs(diff) < 50 ? "On plan" : diff > 0 ? money(diff) + " ahead of plan" : money(-diff) + " behind plan"}</span><span class="note">Plan says ${money(pn)} net worth for ${esc(lbl(F.month))}</span>`;
  }
  const rwBuckets = model.buckets.filter((b) => b.countsToRunway);
  const rwTh = model.buckets.flatMap((b) => b.thresholds).find((t): t is Extract<Threshold, { kind: "runway" }> => t.kind === "runway");
  const rwMonths = rwBuckets.length ? M.runwayMonths(model, R.st) : 0;
  const runwayBlock = rwBuckets.length
    ? `<div><span class="note">Cash cover: ${esc(rwBuckets.map((b) => b.name).join(" + "))}</span><div class="num" style="font-size:18px;font-weight:500">${rwMonths.toFixed(1)}${rwTh ? " of " + rwTh.months : ""} months</div>${rwTh ? `<div class="bar" style="--c:var(${cv(1)});margin-top:6px"><b style="width:${Math.min(100, rwMonths / (rwTh.months || 1) * 100)}%"></b></div>` : ""}</div>` : "";
  const checklist = T.length
    ? `<div class="check"><h2>3 · Do the transfers</h2>${T.map((t) => `<label class="tick"><input type="checkbox" data-tick="${esc(t.id)}"${F.ticks.has(t.id) ? " checked" : ""}><span>${esc(t.label)}</span><b>${money2(t.amount)}</b></label>`).join("")}${Object.keys(a.payoffs).length ? '<span class="note">Check the settlement figure in the lender\'s app before paying a debt off.</span>' : ""}</div>`
    : '<div class="note">3 · No transfers needed this month.</div>';
  out.innerHTML = `<header><h2>2 · Move the money</h2>${planChip ? `<div class="row-actions">${planChip}</div>` : ""}</header>` +
    `<div class="verdict"><span class="vh">${esc(V.headline)}</span>${V.lines.map((l) => `<span class="note">${esc(l)}</span>`).join("")}</div>` +
    `<div><span class="note">Move out of ${esc(fbk().name)} (new money this month ${money2(R.newMoney)})</span><div class="big num">${money2(R.moved)}</div></div>` +
    runwayBlock + `<div class="moves">${rows}</div>${checklist}` +
    `<div class="note">Net worth after these moves: <b class="num">${money2(R.nw)}</b>. Pension is not counted.${ef.assumed.length ? " Assumed from expected: " + ef.assumed.map((k) => esc(formRows().find((f) => f.key === k)?.label ?? k)).join(", ") + "." : ""}</div>` +
    `<div class="buttons"><button type="button" id="ciDraft"${saving ? " disabled" : ""}>Save draft</button><button class="primary" type="button" id="ciDone"${saving || !allTicked ? " disabled" : ""}>${ex && ex.done ? "Replace" : "Mark"} ${esc(lbl(F.month))} done</button>${T.length && !allTicked ? '<span class="note">Tick each transfer once it is made</span>' : ""}</div>`;
}

async function saveCheckin(isDone: boolean) {
  const ef = M.effective(model, done, F.month, F.v), fid = fbk().id;
  if (ef.v.balances[fid] === null || saving) return;
  const v: M.Values = { balances: ef.v.balances as Record<string, number>, debts: ef.v.debts, due: ef.v.due };
  const R = M.compute(model, done, F.month, v);
  let market = 0;
  if (ef.e.curGuess) for (const b of model.buckets) { const t = num(F.v["b:" + b.id]); if (b.market && t !== null) market += t - (ef.e.balances[b.id] ?? 0); }
  const spent = num(F.spent), r2 = M.round2;
  const rec = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, x]) => [k, r2(x)]));
  const doc: Checkin = {
    schema: 2, month: F.month, savedAt: new Date().toISOString(), done: isDone, note: String($("ci_note").value || "").trim().slice(0, 500),
    in: { balances: rec(v.balances), debts: rec(v.debts), due: r2(v.due), ...(spent !== null ? { spent: r2(spent) } : {}) },
    assumed: ef.assumed, avail: r2(R.newMoney), alloc: rec(R.a.to), payoffs: rec(R.a.payoffs), after: R.after, nw: R.nw, market: r2(market), ticks: [...F.ticks],
  };
  saving = true; renderCheckin();
  try {
    await api("/api/checkins/" + doc.month, { method: "PUT", body: JSON.stringify(doc) });
    all = all.filter((c) => c.month !== doc.month).concat([doc]).sort((x, y) => (x.month < y.month ? -1 : 1));
    F.touched = false; toast(`${isDone ? "Saved" : "Draft saved:"} ${lbl(doc.month)}`);
  } catch (e: any) { toast("Could not save: " + e.message); }
  saving = false; afterData();
}

/* ---------- charts ---------- */
function niceStep(raw: number) { const p = Math.pow(10, Math.floor(Math.log10(raw || 1))), f = raw / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p; }
const fmtK = (v: number) => (v < 0 ? "−" : "") + (Math.abs(v) >= 1000 ? M.currency() + Math.round(Math.abs(v) / 100) / 10 + "k" : M.currency() + Math.round(Math.abs(v)));
function lineChart(o: any): string {
  const w = o.w, h = o.h, L = o.l || 44, R = 14, T = 16, B = 24, iw = w - L - R, ih = h - T - B, n = Math.max(1, o.n);
  const vals: number[] = []; (o.act || []).concat(o.plan || []).forEach((p: number[]) => vals.push(p[1])); (o.hl || []).forEach((x: any) => vals.push(x.y));
  let lo = o.zero ? 0 : Math.min(...vals), hi = Math.max(...vals); if (hi <= lo) hi = lo + 1;
  const step = niceStep((hi - lo) / 4); lo = o.zero ? 0 : Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const X = (i: number) => L + iw * i / n, Y = (v: number) => T + ih * (1 - (v - lo) / (hi - lo));
  let s = `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${esc(o.aria)}" style="--cc:var(${o.cc || "--accent"})">`;
  for (let v = lo; v <= hi + 1e-9; v += step) s += `<line class="g" x1="${L}" x2="${w - R}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}"/><text class="t" x="${L - 6}" y="${(Y(v) + 4).toFixed(1)}" text-anchor="end">${fmtK(v)}</text>`;
  const every = Math.max(1, Math.ceil(n / 5)); for (let i = 0; i <= n; i += every) s += `<text class="t" x="${X(i).toFixed(1)}" y="${h - 6}" text-anchor="middle">${esc(o.xl(i))}</text>`;
  (o.hl || []).forEach((x: any) => { s += `<line class="hl" x1="${L}" x2="${w - R}" y1="${Y(x.y).toFixed(1)}" y2="${Y(x.y).toFixed(1)}"/><text class="t" x="${w - R}" y="${(Y(x.y) - 4).toFixed(1)}" text-anchor="end">${esc(x.l)}</text>`; });
  const path = (pts: number[][]) => pts.map((p, j) => (j ? "L" : "M") + X(p[0]).toFixed(1) + " " + Y(p[1]).toFixed(1)).join("");
  if (o.plan && o.plan.length > 1) s += `<path class="pl" d="${path(o.plan)}"/>`;
  const act: number[][] = o.act || [];
  if (act.length > 1) s += `<path class="ar" d="${path(act)}L${X(act[act.length - 1][0]).toFixed(1)} ${Y(lo).toFixed(1)}L${X(act[0][0]).toFixed(1)} ${Y(lo).toFixed(1)}Z"/><path class="ac" d="${path(act)}"/>`;
  act.forEach((p, j) => {
    const last = j === act.length - 1;
    s += `<circle class="dt" cx="${X(p[0]).toFixed(1)}" cy="${Y(p[1]).toFixed(1)}" r="${last ? 5 : 4}"/><circle class="hit" cx="${X(p[0]).toFixed(1)}" cy="${Y(p[1]).toFixed(1)}" r="11"><title>${esc(o.xl(p[0]) + ": " + money(p[1]) + (o.planAt ? " (plan " + money(o.planAt(p[0])) + ")" : ""))}</title></circle>`;
    if (last) s += `<text class="tv" x="${Math.min(X(p[0]), w - R - 2).toFixed(1)}" y="${(Y(p[1]) - 10).toFixed(1)}" text-anchor="${X(p[0]) > w - 70 ? "end" : "middle"}">${money(p[1])}</text>`;
  });
  return s + "</svg>";
}
let chartJobs: { id: string; o: any }[] = [];
function drawCharts() { chartJobs.forEach((j) => { const el = $(j.id); if (!el) return; el.innerHTML = lineChart({ w: Math.floor(el.clientWidth) || 320, ...j.o }); }); }

/* ---------- progress ---------- */
const floatLevelAfter = (c: Checkin) => (c.after.balances[fbk().id] ?? 0) - c.after.due;
const actBal = (c: Checkin, b: Bucket) => (b.kind === "float" ? floatLevelAfter(c) : c.after.balances[b.id] ?? 0);
const allocOf = (c: Checkin): M.Alloc => ({ to: c.alloc, payoffs: c.payoffs, released: 0, info: {}, unallocated: 0 });

function renderProgress() {
  const box = $("tab-progress"), first = done[0], last = done[done.length - 1];
  const H = Math.max(12, (last ? idx(last.month) - idx(planBase) : 0) + 6);
  const xl = (i: number) => lblS(keyOf(idx(planBase) + i));
  const planPts = (fn: (s: State) => number) => { const p: number[][] = []; for (let i = 0; i <= H; i++) p.push([i, fn(planSim.st[i])]); return p; };
  const actPts = (fn: (c: Checkin) => number) => done.map((c) => [idx(c.month) - idx(planBase), fn(c)]);
  chartJobs = [];
  let html = "";
  const rwBuckets = model.buckets.filter((b) => b.countsToRunway);
  if (last && first) {
    const pi = Math.min(M.HORIZON, idx(last.month) - idx(planBase)), gap = last.nw - nw(planSim.st[pi]);
    const market = done.filter((c) => c !== first).reduce((s, c) => s + (c.market || 0), 0), change = last.nw - first.nw;
    const debtNow = model.debts.reduce((s, d) => s + (last.after.debts[d.id] ?? 0), 0), debt0 = model.debts.reduce((s, d) => s + (first.after.debts[d.id] ?? 0), 0);
    const rwNow = rwBuckets.reduce((s, b) => s + actBal(last, b), 0), ess = M.essentials(model, M.stateFromAfter(model, last.after));
    html += `<section class="stats">` +
      `<div class="stat"><span class="k">Net worth</span><span class="v">${money(last.nw)}</span><span class="s">at ${esc(lbl(last.month))} check-in</span></div>` +
      `<div class="stat"><span class="k">Change since ${esc(lbl(first.month))}</span><span class="v">${change >= 0 ? "+" : ""}${money(change)}</span><span class="s">${money(change - market)} from you, ${money(market)} from the market</span></div>` +
      `<div class="stat"><span class="k">Against plan</span><span class="v">${Math.abs(gap) < 50 ? "On plan" : (gap > 0 ? "+" : "−") + money(Math.abs(gap))}</span><span class="s">${Math.abs(gap) < 50 ? `within ${money(50)}` : gap > 0 ? "ahead of the dashed line" : "behind the dashed line"}</span></div>` +
      `<div class="stat"><span class="k">Debts remaining</span><span class="v">${money(debtNow)}</span><span class="s">${debt0 - debtNow >= 0 ? money(debt0 - debtNow) + " paid since " + esc(lbl(first.month)) : ""}</span></div>` +
      (rwBuckets.length ? `<div class="stat"><span class="k">Cash cover</span><span class="v">${(rwNow / ess).toFixed(1)} months</span><span class="s">${esc(rwBuckets.map((b) => b.name).join(" + "))}</span></div>` : "") + `</section>`;
  } else {
    html += '<div class="empty"><strong style="color:var(--fg)">No confirmed check-ins yet</strong><span>The dashed line below is the plan from your starting figures. Each month you mark a check-in done, a dot lands on it.</span><button class="primary" type="button" data-go="checkin">Open the monthly check-in</button></div>';
  }
  html += `<div class="panel"><header><h2>Net worth, actual against plan</h2><div class="legend"><span><i class="ln"></i>Your check-ins</span><span><i class="ln dash"></i>Plan from ${esc(lbl(planBase))}</span></div></header><div class="chart" id="ch_nw"></div></div>`;
  chartJobs.push({ id: "ch_nw", o: { h: 240, n: H, zero: false, xl, aria: "Net worth by month, actual against plan", act: actPts((c) => c.nw), plan: planPts(nw), planAt: (i: number) => nw(planSim.st[Math.min(i, M.HORIZON)]) } });
  type Mini = { id: string; t: string; cc: string; get: (s: State) => number; act: (c: Checkin) => number; hl: { y: number; l: string }[] };
  const minis: Mini[] = [];
  if (rwBuckets.length) {
    const rwTh = model.buckets.flatMap((b) => b.thresholds).find((t): t is Extract<Threshold, { kind: "runway" }> => t.kind === "runway");
    minis.push({ id: "runway", t: `Cash cover · ${rwBuckets.map((b) => b.name).join(" + ")}`, cc: cv(1), get: (s) => M.runwayCash(model, s), act: (c) => rwBuckets.reduce((t, b) => t + actBal(c, b), 0), hl: rwTh ? [{ y: rwTh.months * M.essentials(model, planSim.st[0]), l: rwTh.months + " months" }] : [] });
  }
  for (const b of model.buckets) {
    const t = M.targetOf(model, planSim.st[0], b);
    minis.push({ id: "b_" + b.id, t: b.name, cc: cv(b.color), get: (s) => s.bal[b.id] ?? 0, act: (c) => actBal(c, b), hl: t !== null ? [{ y: t, l: "target" }] : [] });
  }
  for (const d of model.debts) minis.push({ id: "d_" + d.id, t: `${d.name} remaining`, cc: "--c-debt", get: (s) => s.debt[d.id] ?? 0, act: (c) => c.after.debts[d.id] ?? 0, hl: [] });
  html += `<div class="panel"><header><h2>Bucket by bucket</h2><span class="note">Dashed line is the plan. Dots are your check-ins.</span></header><div class="minis">` + minis.map((mi) => {
    chartJobs.push({ id: "ch_" + mi.id, o: { h: 150, l: 40, n: H, zero: true, cc: mi.cc, xl, hl: mi.hl, aria: mi.t + " by month", act: actPts(mi.act), plan: planPts(mi.get), planAt: (i: number) => mi.get(planSim.st[Math.min(i, M.HORIZON)]) } });
    return `<div class="mini"><h3>${esc(mi.t)}</h3><div class="chart" id="ch_${esc(mi.id)}"></div></div>`;
  }).join("") + "</div></div>";

  const ms = M.milestonesFor(model, planSim.st[0]);
  html += `<div class="panel"><header><h2>Milestones</h2><span class="note">Planned from your earliest confirmed check-in. Forecast from your latest.</span></header><div class="tablewrap"><table><thead><tr><th>Milestone</th><th>Planned</th><th>Forecast</th><th>Status</th></tr></thead><tbody>` + ms.map((m) => {
    const pj = M.firstHit(model, m, planSim), fj = M.firstHit(model, m, fcSim);
    const rc = done.find((c) => m.hit(model, M.stateFromAfter(model, c.after), allocOf(c)));
    const pk = pj < 0 ? null : keyOf(idx(planBase) + pj), fk = fj < 0 ? null : keyOf(idx(fcBase) + fj);
    let st: string;
    if (rc) st = `<span class="chip good">Reached ${esc(lbl(rc.month))}</span>`;
    else if (!pk || !fk) st = '<span class="chip mute">Beyond 10 years</span>';
    else { const d = idx(fk) - idx(pk); st = d <= 0 ? '<span class="chip good">On plan</span>' : `<span class="chip warn">${d} month${d > 1 ? "s" : ""} later than plan</span>`; }
    return `<tr><td>${esc(m.title)}</td><td>${pk ? esc(lbl(pk)) : "none"}</td><td>${fk ? esc(lbl(fk)) : "none"}</td><td>${st}</td></tr>`;
  }).join("") + "</tbody></table></div></div>";

  html += '<div class="panel"><header><h2>History</h2><div class="row-actions"><button type="button" id="hCsv">Download CSV</button></div></header>';
  if (!all.length) html += '<div class="note">Saved check-ins list here, newest first.</div>';
  else html += '<div class="tablewrap"><table><thead><tr><th>Month</th><th class="r">Net worth</th><th class="r">Moved</th>' + model.buckets.map((b) => `<th class="r">${esc(b.name)}</th>`).join("") + model.debts.map((d) => `<th class="r">${esc(d.name)}</th>`).join("") + "<th>Note</th><th></th></tr></thead><tbody>" +
    all.slice().reverse().map((c) => {
      const del = pendingDelete === c.month ? `<button type="button" data-del="${c.month}" data-confirm="1" style="color:var(--warn)">Confirm delete</button> <button type="button" data-cancel="1">Cancel</button>` : `<button type="button" class="linkbtn" data-del="${c.month}">Delete</button>`;
      const moved = Object.entries(c.alloc).filter(([k]) => k !== fbk().id).reduce((s, [, x]) => s + x, 0);
      return `<tr><td><button type="button" class="linkbtn" data-edit="${c.month}">${esc(lbl(c.month))}</button>${c.done ? "" : ' <span class="chip acc">draft</span>'}</td><td class="r">${money(c.nw)}</td><td class="r">${money(moved)}</td>` +
        model.buckets.map((b) => `<td class="r">${c.after.balances[b.id] === undefined ? "" : money(actBal(c, b))}</td>`).join("") + model.debts.map((d) => `<td class="r">${c.after.debts[d.id] === undefined ? "" : money(c.after.debts[d.id])}</td>`).join("") + `<td>${esc(c.note || "")}</td><td>${del}</td></tr>`;
    }).join("") + "</tbody></table></div>";
  html += "</div>";
  box.innerHTML = html;
  drawCharts();
}

/* ---------- forecast ---------- */
const pill = (cls: string, txt: string) => `<span class="pill ${cls}">${esc(txt)}</span>`;
const delta = (v: number, sign?: string) => `<span class="delta${v > 0.5 ? " on" : ""}">${v > 0.5 ? (sign || "+") + money(v) : "no change"}</span>`;
function tank(o: any): string {
  return `<article class="bucket" style="--c:var(${o.c})"><header><span class="step${o.n ? "" : " nostep"}">${o.n || "·"}</span><h3>${esc(o.name)}</h3></header>` +
    `<div class="tank" role="img" aria-label="${esc(o.name)} ${Math.round(o.pct)}% full"><div class="water" style="height:${Math.max(0, Math.min(100, o.pct))}%"></div></div>` +
    `<div class="bal">${o.bal}</div><div class="tgt">${esc(o.tgt)}</div><div class="foot">${o.pill}${o.delta}</div></article>`;
}
const fcLabel = (i: number) => (i === 0 ? "Latest check-in" : lbl(keyOf(idx(fcBase) + i)));
const STATUS_PILL: Record<M.BucketStatus, [string, string]> = { full: ["full", "Full"], filling: ["filling", "Filling"], limit: ["active", "At monthly cap"], waiting: ["wait", "Waiting"], sink: ["filling", "Receiving"] };
function renderForecast() {
  const last = done[done.length - 1];
  $("fcFrom").textContent = last ? `Starting from your ${lbl(last.month)} check-in. Each step is one more month.` : "No confirmed check-ins yet, so this starts from your starting figures (Buckets tab).";
  const s = fcSim.st[fcK], a = fcSim.al[fcK], s0 = fcSim.st[0];
  let spare = num($("fc_spare").value); if (spare === null) spare = M.planSpare(model);
  $("monthV").textContent = fcLabel(fcK) + (fcK ? " · month " + fcK : "");
  const debtNow = model.debts.reduce((t, d) => t + (s.debt[d.id] ?? 0), 0);
  const rwBuckets = model.buckets.filter((b) => b.countsToRunway);
  $("stats").innerHTML =
    `<div class="stat"><span class="k">Free cash each month</span><span class="v">${money2(spare)}</span><span class="s">pay minus bills and debt minimums</span></div>` +
    (rwBuckets.length ? `<div class="stat"><span class="k">Cash cover</span><span class="v">${M.runwayMonths(model, s).toFixed(1)} months</span><span class="s">${money(M.runwayCash(model, s))} across ${esc(rwBuckets.map((b) => b.name).join(" + "))}</span></div>` : "") +
    `<div class="stat"><span class="k">Debts remaining</span><span class="v">${money(debtNow)}</span><span class="s">${model.debts.length ? esc(model.debts.map((d) => d.name).join(", ")) : "no debts"}</span></div>` +
    `<div class="stat"><span class="k">Net worth</span><span class="v">${money(nw(s))}</span><span class="s">${nw(s) >= nw(s0) ? "+" : "−"}${money(Math.abs(nw(s) - nw(s0)))} since the start</span></div>`;
  let h = "";
  for (const b of model.buckets) {
    const bal = s.bal[b.id] ?? 0, target = M.targetOf(model, s, b), to = a?.to[b.id] ?? 0;
    const status = a ? M.statusOf(a.info[b.id], to) : (target !== null && M.roomOf(model, s, b) <= M.EPS ? "full" : "waiting");
    const [pc, pt] = a ? STATUS_PILL[status] : status === "full" ? STATUS_PILL.full : ["wait", "Now"];
    const parts = [b.thresholds.length ? "stops at " + (target !== null ? money(target) : "its limit") : "takes whatever is left", b.monthlyCap !== null ? `max ${money(b.monthlyCap)} a month` : ""].filter(Boolean).join(", ");
    h += tank({ n: b.tier, c: cv(b.color), name: b.name, pct: target !== null && target > 0 ? bal / target * 100 : Math.min(100, bal / 10000 * 100), bal: money(bal), tgt: b.kind === "float" ? parts + `. Excludes ${money(M.dueOf(model, s))} held for debt payments.` : parts, pill: pill(pc, pt), delta: delta(to) });
  }
  for (const d of model.debts) {
    const bal = s.debt[d.id] ?? 0, st0 = s0.debt[d.id] ?? 0, paid = (a?.debtPaid?.[d.id]?.paid ?? 0) + (a?.payoffs[d.id] ?? 0);
    h += tank({ n: 0, c: "--c-debt", name: d.name, pct: st0 > 0 ? bal / st0 * 100 : 0, bal: money(bal), tgt: `of ${money(st0)} at the start`, pill: bal > M.EPS ? pill("active", "Paying") : pill("full", "Cleared"), delta: delta(paid, "−") });
  }
  $("buckets").innerHTML = h;
  const total = spare + (a?.freed ?? 0) + (a?.income ?? 0), shown = a ? model.buckets.filter((b) => (a.to[b.id] ?? 0) > 0.5) : [];
  $("flowH").textContent = fcK === 0 ? "Where each month's money goes" : `Where ${fcLabel(fcK)}'s money went`;
  const extras = [a?.freed ? `${money(a.freed)} freed from debts` : "", a?.income ? `${money(a.income)} one-off income` : "", a?.expenses ? `${money(a.expenses)} one-off expense paid out` : ""].filter(Boolean);
  $("flowT").textContent = money(total) + (extras.length ? " (" + extras.join(", ") + ")" : "");
  $("flowbar").innerHTML = fcK === 0 ? "" : shown.map((b) => `<i style="--c:var(${cv(b.color)});flex:${a!.to[b.id]} 1 0" title="${esc(b.name)} ${money(a!.to[b.id])}"></i>`).join("");
  $("legend").innerHTML = fcK === 0 ? '<span class="note">Move the month slider to see one month\'s split.</span>' : shown.map((b) => `<span style="--c:var(${cv(b.color)})"><i></i>${esc(b.name)} <b class="num">${money(a!.to[b.id])}</b></span>`).join("");
  const ms = M.milestonesFor(model, s0);
  let firstNot = -1;
  $("ms").innerHTML = ms.map((m, i) => {
    const at = M.firstHit(model, m, fcSim), isDone = (at >= 0 && at <= fcK);
    if (!isDone && firstNot < 0) firstNot = i;
    return `<li class="${isDone ? "done" : (i === firstNot ? "now" : "")}"><span class="dot"></span><span>${esc(m.title)}</span>` +
      (at < 0 ? '<span class="when">beyond 10 yrs</span>' : (at === 0 ? '<span class="when">already</span>' : `<button type="button" data-k="${Math.min(at, MAXK)}">${esc(lbl(keyOf(idx(fcBase) + at)))}</button>`)) + "</li>";
  }).join("");
}

/* ---------- buckets editor ---------- */
const usedBucket = (id: string) => all.some((c) => id in c.after.balances || id in c.in.balances);
const usedDebt = (id: string) => all.some((c) => id in c.after.debts);
function uniqueId(name: string, taken: string[]): string {
  let base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 18);
  if (!/^[a-z]/.test(base)) base = "b-" + base;
  let id = base, n = 2;
  while (taken.includes(id) || !isSlug(id)) id = `${base}-${n++}`.slice(0, 24);
  return id;
}
function describeBucket(b: Bucket): string {
  const active = plan.buckets.filter((x) => !x.archived);
  const minTier = Math.min(...active.map((x) => x.tier));
  const mates = active.filter((x) => x.tier === b.tier && x.id !== b.id);
  const parts: string[] = [];
  parts.push(b.tier === minTier ? "Filled first (it has the top priority)." : `Takes money once the buckets before priority ${b.tier} are full or at their monthly cap.`);
  if (mates.length) { const W = b.weight + mates.reduce((s, x) => s + x.weight, 0); parts.push(`Shares priority ${b.tier} with ${mates.map((x) => x.name).join(", ")}: it gets ${Math.round((b.weight / W) * 100)}% of that priority's money while they all have room.`); }
  const ph = b.thresholds.map((t) => {
    switch (t.kind) {
      case "amount": return money(t.amount);
      case "months": return `${t.months} month${t.months === 1 ? "" : "s"} of ${t.of === "pay" ? "take-home" : "essentials"}`;
      case "debt": return `the balance of ${plan.debts.find((d) => d.id === t.debtId)?.name ?? "a debt"}`;
      case "runway": return `enough cash across the cover buckets for ${t.months} months of essentials`;
    }
  });
  parts.push(ph.length ? `Stops at the largest of: ${ph.join("; ")}.` : "Never full: takes whatever is left.");
  if (b.monthlyCap !== null) parts.push(`Accepts at most ${money(b.monthlyCap)} a month.`);
  if (b.debtId) parts.push(`When it covers ${plan.debts.find((d) => d.id === b.debtId)?.name ?? "the debt"}, the debt is paid off in one payment.`);
  return parts.join(" ");
}
function thrRow(b: Bucket, t: Threshold, ti: number): string {
  const kinds: [string, string][] = [["amount", "Fixed amount"], ["months-pay", "Months of take-home"], ["months-essentials", "Months of essentials"], ["debt", "Balance of a debt"], ["runway", "Cash cover (months of essentials)"]];
  const cur = t.kind === "months" ? `months-${t.of === "pay" ? "pay" : "essentials"}` : t.kind;
  let val = "";
  if (t.kind === "amount") val = `<input type="number" step="any" min="0" data-bk="${esc(b.id)}" data-t="${ti}" data-tf="value" value="${t.amount}" aria-label="Amount">`;
  else if (t.kind === "months" || t.kind === "runway") val = `<input type="number" step="any" min="0" data-bk="${esc(b.id)}" data-t="${ti}" data-tf="value" value="${t.months}" aria-label="Months">`;
  else val = `<select data-bk="${esc(b.id)}" data-t="${ti}" data-tf="debt" aria-label="Debt">${plan.debts.map((d) => `<option value="${esc(d.id)}"${d.id === t.debtId ? " selected" : ""}>${esc(d.name)}</option>`).join("")}</select>`;
  return `<div class="thr"><select data-bk="${esc(b.id)}" data-t="${ti}" data-tf="kind" aria-label="Full at">${kinds.map(([k, l]) => `<option value="${k}"${k === cur ? " selected" : ""}>${l}</option>`).join("")}</select>${val}<button type="button" data-act="delthr" data-bk="${esc(b.id)}" data-t="${ti}" aria-label="Remove threshold">Remove</button></div>`;
}
/** Which bucket cards are open for editing. Kept across re-renders. */
const openBuckets = new Set<string>();
/** The one-line version of a bucket's rules, shown while its card is closed. */
function bucketSummary(b: Bucket): string {
  const debt = (id: string | null) => plan.debts.find((d) => d.id === id)?.name ?? "a debt";
  const limits = b.thresholds.map((t) => t.kind === "amount" ? money(t.amount) : t.kind === "months" ? `${t.months} month${t.months === 1 ? "" : "s"} of ${t.of === "pay" ? "pay" : "essentials"}` : t.kind === "runway" ? `${t.months} months of cash cover` : `the ${debt(t.debtId)} balance`);
  const parts = [limits.length ? `Full at ${limits.join(" or ")}${limits.length > 1 ? ", whichever is more" : ""}` : "Never full: takes what is left"];
  const mates = plan.buckets.filter((x) => !x.archived && x.tier === b.tier);
  if (!b.archived && mates.length > 1) parts.push(`${Math.round((b.weight / mates.reduce((s, x) => s + x.weight, 0)) * 100)}% share`);
  if (b.monthlyCap !== null) parts.push(`up to ${money(b.monthlyCap)} a month`);
  return parts.join(" · ");
}
/** What the bucket holds now (last done check-in, else its starting balance) and how full that makes it. */
function bucketLevel(b: Bucket): { balance: number; target: number | null } {
  const last = all.filter((c) => c.done).slice(-1)[0];
  const st = last ? M.stateFromAfter(model, last.after) : M.startState(model);
  const mb = model.buckets.find((x) => x.id === b.id);
  return { balance: st.bal[b.id] ?? b.startBalance, target: mb ? M.limitOf(model, st, mb) : null };
}
function levelHtml(b: Bucket): string {
  const { balance, target } = bucketLevel(b);
  const pct = target === null ? 100 : target > 0 ? Math.max(0, Math.min(100, (balance / target) * 100)) : 100;
  return `<span class="num">${esc(money(balance))}${target !== null ? `<small> ${balance > target + 0.5 ? "· limit" : "of"} ${esc(money(target))}</small>` : ""}</span><span class="bar${target === null ? " sink" : ""}"><b style="width:${pct.toFixed(1)}%"></b></span>`;
}
function bucketCard(b: Bucket): string {
  const isFloat = b.kind === "float", id = esc(b.id), open = openBuckets.has(b.id);
  const field = (label: string, f: string, attrs: string) => `<label class="f">${label}<input data-bk="${id}" data-f="${f}" ${attrs}></label>`;
  return `<div class="bk${b.archived ? " off" : ""}${open ? " open" : ""}" style="--c:var(${cv(b.color)})" data-card="${id}">
    <div class="head">
      ${b.archived ? "<span></span>" : `<button type="button" class="grip" data-grip="${id}" title="Drag to reorder, or use the up and down arrow keys" aria-label="Reorder ${esc(b.name)}. Use the up and down arrow keys.">⠿</button>`}
      <button type="button" class="sum" data-act="toggle" data-bk="${id}" aria-expanded="${open}" aria-controls="bkb-${id}">
        <span class="who"><b data-title="${id}">${esc(b.name)}</b><small data-sum="${id}">${esc(bucketSummary(b))}</small></span>
        <span class="lvl" data-lvl="${id}">${levelHtml(b)}</span>
        <span class="more">${open ? "Close" : "Edit"}</span>
      </button>
    </div>
    <div class="body" id="bkb-${id}"${open ? "" : " hidden"}>
      <fieldset><legend>Basics</legend><div class="grid">
        ${field("Name", "name", `type="text" value="${esc(b.name)}" maxlength="40"`)}
        ${field(isFloat ? "Balance today (whole account)" : "Starting balance", "startBalance", `type="number" min="0" step="any" value="${b.startBalance}"`)}
        <label class="f">Colour<select data-bk="${id}" data-f="color">${COLOR_NAMES.map((n, i) => `<option value="${i}"${i === b.color ? " selected" : ""}>${n}</option>`).join("")}</select></label>
      </div></fieldset>
      <fieldset><legend>When is it full?</legend>
        <p class="note">${b.thresholds.length > 1 ? "It stops taking money at the largest of these limits." : b.thresholds.length ? "It stops taking money at this limit." : "No limit: it never fills, so it takes whatever is left."}</p>
        ${b.thresholds.map((t, i) => thrRow(b, t, i)).join("")}
        <div><button type="button" data-act="addthr" data-bk="${id}">Add a limit</button></div>
      </fieldset>
      <fieldset><legend>How it fills</legend><div class="grid">
        ${field("Priority (1 fills first)", "tier", `type="number" min="1" max="99" step="1" value="${b.tier}"`)}
        ${field("Weight (share when priorities tie)", "weight", `type="number" min="0.1" step="any" value="${b.weight}"`)}
        ${field("Most per month (blank = any)", "monthlyCap", `type="number" min="0" step="any" value="${b.monthlyCap ?? ""}"`)}
      </div></fieldset>
      <fieldset><legend>Options</legend><div class="grid">
        <label class="f">Pays off a debt<select data-bk="${id}" data-f="debtId"${isFloat ? " disabled" : ""}><option value="">None</option>${plan.debts.map((d) => `<option value="${esc(d.id)}"${d.id === b.debtId ? " selected" : ""}>${esc(d.name)}</option>`).join("")}</select></label>
        <label class="chk"><input type="checkbox" data-bk="${id}" data-f="countsToRunway"${b.countsToRunway ? " checked" : ""}> Counts towards cash cover</label>
        <label class="chk"><input type="checkbox" data-bk="${id}" data-f="market"${b.market ? " checked" : ""}> Value moves with a market</label>
      </div></fieldset>
      <div class="reads" data-reads="${id}">${esc(describeBucket(b))}</div>
      <div class="row-actions">${isFloat ? '<span class="note">The current account: there is always exactly one.</span>' : `<button type="button" data-act="archive" data-bk="${id}">${b.archived ? "Restore" : "Archive"}</button>${usedBucket(b.id) ? '<span class="note">Used by saved check-ins, so it can be archived but not deleted.</span>' : `<button type="button" data-act="delete" data-bk="${id}">Delete</button>`}`}</div>
    </div>
  </div>`;
}
/** Updates the closed-card text of every bucket in place, so typing never loses focus. */
function refreshSummaries() {
  for (const b of plan.buckets) {
    const set = (sel: string, html: string) => { const el = document.querySelector(`[${sel}="${b.id}"]`); if (el) el.innerHTML = html; };
    set("data-title", esc(b.name)); set("data-sum", esc(bucketSummary(b))); set("data-lvl", levelHtml(b)); set("data-reads", esc(describeBucket(b)));
  }
}
function renderBuckets() {
  const active = plan.buckets.filter((b) => !b.archived), arch = plan.buckets.filter((b) => b.archived);
  const ordered = [...active].map((b, i) => ({ b, i })).sort((x, y) => x.b.tier - y.b.tier || x.i - y.i).map((x) => x.b);
  const heading = (b: Bucket, i: number) => {
    if (ordered[i - 1]?.tier === b.tier) return "";
    const shared = ordered.filter((x) => x.tier === b.tier).length > 1;
    return `<h3 class="tierlbl">Priority ${b.tier}<span>${[i === 0 ? "fills first" : "then", shared ? "these fill together" : ""].filter(Boolean).join(", ")}</span></h3>`;
  };
  $("bkList").innerHTML = ordered.map((b, i) => heading(b, i) + bucketCard(b)).join("") + (arch.length ? `<h3 class="tierlbl">Archived<span>takes no money</span></h3>` + arch.map(bucketCard).join("") : "");
  $("debtList").innerHTML = plan.debts.length ? plan.debts.map((d) => `<div class="rowline">
      <label class="f">Name<input type="text" data-dt="${esc(d.id)}" data-f="name" value="${esc(d.name)}" maxlength="40"></label>
      <label class="f">Balance<input type="number" min="0" step="any" data-dt="${esc(d.id)}" data-f="balance" value="${d.balance}"></label>
      <label class="f">APR (%)<input type="number" min="0" step="any" data-dt="${esc(d.id)}" data-f="apr" value="${d.apr}"></label>
      <label class="f" title="The least your lender makes you pay each month">Minimum monthly payment (what the lender requires)<input type="number" min="0" step="any" data-dt="${esc(d.id)}" data-f="minPayment" value="${d.minPayment}"></label>
      <div class="row-actions"><button type="button" data-act="debtarchive" data-dt="${esc(d.id)}">${d.archived ? "Restore" : "Archive"}</button>${usedDebt(d.id) ? "" : `<button type="button" data-act="debtdelete" data-dt="${esc(d.id)}">Delete</button>`}</div>
    </div>`).join("") : '<div class="note">No debts.</div>';
  $("evList").innerHTML = plan.events.length ? plan.events.map((e) => `<div class="rowline">
      <label class="f">Month<input type="month" data-ev="${esc(e.id)}" data-f="month" value="${esc(e.month)}"></label>
      <label class="f">Kind<select data-ev="${esc(e.id)}" data-f="kind"><option value="expense"${e.kind === "expense" ? " selected" : ""}>Expense</option><option value="income"${e.kind === "income" ? " selected" : ""}>Income</option></select></label>
      <label class="f">Paid from<select data-ev="${esc(e.id)}" data-f="bucketId"${e.kind === "income" ? " disabled" : ""}>${plan.buckets.filter((b) => !b.archived).map((b) => `<option value="${esc(b.id)}"${b.id === e.bucketId ? " selected" : ""}>${esc(b.name)}</option>`).join("")}</select></label>
      <label class="f">Amount<input type="number" min="0" step="any" data-ev="${esc(e.id)}" data-f="amount" value="${e.amount}"></label>
      <label class="f">Label<input type="text" data-ev="${esc(e.id)}" data-f="label" value="${esc(e.label)}" maxlength="60"></label>
      <div class="row-actions"><button type="button" data-act="evdelete" data-ev="${esc(e.id)}">Delete</button></div>
    </div>`).join("") : '<div class="note">None planned.</div>';
  }
function planChanged(structural = false) {
  rebuild(); queuePlanSave();
  if (structural) renderBuckets(); else refreshSummaries();
}
/** Turn onboarding answers into the live plan. History is kept: any bucket or debt a saved check-in uses stays, archived. */
async function applyAnswers(ans: Answers) {
  const d = planFromAnswers(ans);
  const usedB = new Set<string>(), usedD = new Set<string>();
  for (const c of all) { Object.keys(c.after.balances).forEach((k) => usedB.add(k)); Object.keys(c.in.balances).forEach((k) => usedB.add(k)); Object.keys(c.after.debts).forEach((k) => usedD.add(k)); }
  const keepEvents = plan.events.filter((e) => hasPlan && (e.kind === "income" || (e.bucketId && d.buckets.some((b) => b.id === e.bucketId))));
  if (hasPlan) {
    for (const b of plan.buckets) if (!d.buckets.some((x) => x.id === b.id) && usedB.has(b.id)) d.buckets.push({ ...b, archived: true, debtId: null, thresholds: b.thresholds.filter((t) => t.kind !== "debt") });
    for (const x of plan.debts) if (!d.debts.some((y) => y.id === x.id) && usedD.has(x.id)) d.debts.push({ ...x, archived: true });
    d.config.annual = plan.config.annual;
  }
  d.events = keepEvents;
  const v = validatePlan(d);
  if (typeof v === "string") throw new Error(v);
  await api("/api/plan", { method: "PUT", body: JSON.stringify(v) });
  plan = v; hasPlan = true;
  fillIncome(); rebuild(); afterData(); showTab("checkin");
  toast(all.length ? "Setup updated. Your history is untouched." : "All set. Do your first check-in.");
}
/** The answers a re-run starts from, read back out of the current plan and latest check-in. */
function currentAnswers(): Partial<Answers> {
  const last = all.filter((c) => c.done).slice(-1)[0];
  const bal = (id: string) => (last ? last.after.balances[id] : plan.buckets.find((b) => b.id === id)?.startBalance) ?? 0;
  const fid = M.floatBucket(model)?.id ?? "float";
  return {
    currency: plan.config.currency, pay: plan.config.pay, needs: plan.config.needs, spend: plan.config.spend, payday: plan.config.payday,
    current: Math.max(0, Math.round(bal(fid) - (last?.after.due ?? 0))), savings: Math.round(bal("emergency") + bal("goals")), goalsSaved: Math.round(bal("goals")), investments: Math.round(bal("freedom")),
    debts: plan.debts.filter((x) => !x.archived).map((x) => ({ name: x.name, balance: last ? (last.after.debts[x.id] ?? x.balance) : x.balance, apr: x.apr, minPayment: x.minPayment })),
  };
}
function startOnboarding(rerun: boolean) {
  runOnboarding({ rerun, initial: rerun ? currentAnswers() : undefined, onDone: applyAnswers, onCancel: () => { /* nothing changed */ } });
}

/* ---------- tip jar ---------- */
function renderTip() {
  const el = $("tipCard"); if (!el) return;
  if (!tipInfo.due) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = `<div><strong>Has Downspout been useful?</strong><span>It is free, open source and built by one person who likes self-hosting more than subscriptions. If it earned its keep, a beer helps keep it maintained. Nothing is locked either way.</span></div>
    <div class="row-actions"><a class="btn primary" id="tipGo" href="${esc(tipInfo.url)}" target="_blank" rel="noopener noreferrer">Buy me a beer 🍺</a><button type="button" data-tip="later">Maybe later</button><button type="button" data-tip="never">Don't ask again</button></div>`;
}
async function tipAction(action: string) {
  tipInfo.due = false; renderTip();
  try { await api("/api/tip", { method: "POST", body: JSON.stringify({ action }) }); } catch { /* the card is already hidden; it returns next load if this failed */ }
}

/* ---------- shell ---------- */
function toast(msg: string) { const t = $("toast"); t.textContent = msg; t.classList.add("show"); clearTimeout((toast as any).t); (toast as any).t = setTimeout(() => t.classList.remove("show"), 2800); }
function setStatus() {
  const el = $("status"), m = { start: ["Loading…", ""], ok: ["Saved on the server", "ok"], error: ["Cannot reach the server", "bad"] }[loadState];
  el.textContent = m[0]; el.className = "badge " + m[1];
}
function showTab(t: string) {
  if (!TABS.includes(t)) t = "checkin";
  tab = t;
  for (const x of TABS) { $("tab-" + x).hidden = x !== t; $("tabb-" + x).setAttribute("aria-selected", x === t ? "true" : "false"); }
  if (t === "buckets") renderBuckets();
  if (t === "checkin") renderForm(); else renderActive(); // the boxes follow the buckets, so rebuild them when coming back
}
function renderActive() { if (tab === "checkin") renderCheckin(); else if (tab === "progress") renderProgress(); else if (tab === "forecast") renderForecast(); }
function afterData() { rebuild(); recompute(); if (!F.touched) seedForm(); renderActive(); renderTip(); }

/* ---------- sign-in ---------- */
function showScreen(which: "login" | "setup" | "app") {
  $("login").hidden = which !== "login"; $("setup").hidden = which !== "setup"; $("app").hidden = which !== "app";
  $("logout").hidden = which !== "app" || insecureMode;
  if (which !== "app") { $("sub").textContent = ""; (document.querySelector(which === "login" ? (signIn.usernameSet ? "#user" : "#pw") : "#user1") as HTMLInputElement | null)?.focus(); }
  else $("sub").textContent = "Your monthly check-in: type in your balances, do the transfers it lists.";
}
let insecureMode = false;
interface SignIn { passwordSet: boolean; usernameSet: boolean; sso: { name: string; url: string } | null }
let signIn: SignIn = { passwordSet: false, usernameSet: false, sso: null };
const SSO_PROBLEMS: Record<string, string> = {
  not_allowed: "That account is not on this server's list of people who may sign in.",
  denied: "The sign-in was cancelled or refused.",
  expired: "That sign-in took too long or was started in another tab. Try again.",
  busy: "Too many failed attempts, wait five minutes.",
  unavailable: "The sign-in provider cannot be reached. The server log says why.",
  failed: "The sign-in did not work. The server log says why.",
};
/** Offer only the ways in that exist: the provider button, the password, or both. */
function renderSignIn() {
  const { passwordSet, usernameSet, sso } = signIn;
  $("sso").hidden = !sso; $("ssoOr").hidden = !sso || !passwordSet; $("pwLogin").hidden = !passwordSet; $("user").hidden = !usernameSet;
  if (sso) { $("ssoGo").textContent = "Sign in with " + sso.name; ($("ssoGo") as unknown as HTMLAnchorElement).href = sso.url; }
  $("pwCurField").hidden = !passwordSet;
  $("pwHelp").textContent = !passwordSet ? "You sign in with " + (sso?.name ?? "your provider") + ". Add a username and password if you want a second way in."
    : usernameSet ? "Leave a box empty to keep what you have." : "You sign in with a password only. Add a username to be asked for both.";
}
/** The server sends problems back as ?signin=code. Show it once, then tidy the address. */
function takeSsoProblem(): string {
  const code = new URLSearchParams(location.search).get("signin");
  if (code === null) return "";
  history.replaceState(null, "", location.pathname + location.hash);
  return SSO_PROBLEMS[code] ?? SSO_PROBLEMS.failed!;
}
/** Decide what to show: create a password, log in, or load the app. */
async function boot() {
  try {
    const s: any = await (await fetch("/api/auth/status")).json();
    insecureMode = !!s.insecure;
    signIn = { passwordSet: !!s.passwordSet, usernameSet: !!s.usernameSet, sso: s.sso ?? null };
    renderSignIn();
    const problem = takeSsoProblem(); if (problem) $("loginMsg").textContent = problem;
    if (!s.passwordSet && !s.insecure && !s.sso) { showScreen("setup"); loadState = "ok"; setStatus(); return; }
    if (!s.authed) { showScreen("login"); loadState = "ok"; setStatus(); return; }
    await load();
  } catch { loadState = "error"; setStatus(); }
}
async function authPost(path: string, body: unknown): Promise<string> {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (r.ok) return "";
  return ((await r.json().catch(() => ({}))) as any).error || r.statusText;
}

async function load() {
  try {
    const r = await api("/api/state"), s: any = await r.json();
    all = (s.checkins as Checkin[]).map((c) => ({ ...c, done: c.done !== false, ticks: c.ticks || [], market: c.market || 0 }));
    tipInfo = s.tip ?? tipInfo; $("version").textContent = s.version ?? "";
    hasPlan = !!s.plan;
    if (s.plan) plan = s.plan as Plan;
    fillIncome(); rebuild();
    loadState = "ok"; showScreen("app");
    setStatus(); afterData(); if (tab === "buckets") renderBuckets();
    if (!hasPlan) startOnboarding(false);
  } catch (e: any) { if (e.message !== "unauthorised") { loadState = "error"; setStatus(); } }
}

/* ---------- events ---------- */
$("tabs").addEventListener("click", (e: any) => { const b = e.target.closest("button[data-tab]"); if (b) location.hash = b.dataset.tab; });
window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));
$("tab-progress").addEventListener("click", async (e: any) => {
  const g = e.target.closest("[data-go]"); if (g) { location.hash = g.dataset.go; return; }
  const ed = e.target.closest("[data-edit]"); if (ed) { goMonth(ed.dataset.edit); location.hash = "checkin"; return; }
  if (e.target.closest("[data-cancel]")) { pendingDelete = null; renderProgress(); return; }
  if (e.target.closest("#hCsv")) { download("/api/export.csv", "downspout-history.csv").catch((x) => toast(x.message)); return; }
  const d = e.target.closest("[data-del]");
  if (d) {
    const key = d.dataset.del;
    if (d.dataset.confirm) {
      pendingDelete = null;
      try { await api("/api/checkins/" + key, { method: "DELETE" }); all = all.filter((c) => c.month !== key); toast("Deleted " + lbl(key)); afterData(); }
      catch (x: any) { toast("Could not delete: " + x.message); }
    } else { pendingDelete = key; renderProgress(); }
  }
});
$("ciForm").addEventListener("input", (e: any) => { const k = e.target.dataset.k; if (!k) return; F.v[k] = e.target.value; F.touched = true; renderCheckin(); });
$("ci_spent").addEventListener("input", (e: any) => { F.spent = e.target.value; F.touched = true; renderCheckin(); });
$("ci_note").addEventListener("input", (e: any) => { F.note = e.target.value; F.touched = true; });
$("ci_month").addEventListener("change", (e: any) => { if (e.target.value) goMonth(e.target.value); });
$("ci_prev").addEventListener("click", () => goMonth(keyOf(idx(F.month) - 1)));
$("ci_next").addEventListener("click", () => goMonth(keyOf(idx(F.month) + 1)));
$("ci_today").addEventListener("click", () => goMonth(nowKey));
$("ciStrip").addEventListener("click", (e: any) => { const b = e.target.closest("button[data-m]"); if (b) goMonth(b.dataset.m); });
$("ciOut").addEventListener("click", (e: any) => {
  if (e.target.closest("#ciDraft")) saveCheckin(false);
  else if (e.target.closest("#ciDone")) saveCheckin(true);
});
$("ciOut").addEventListener("change", (e: any) => {
  const id = e.target.dataset && e.target.dataset.tick; if (!id) return;
  if (e.target.checked) F.ticks.add(id); else F.ticks.delete(id);
  F.touched = true; renderCheckin();
});
$("figs").addEventListener("input", () => { readIncome(); recompute(); renderActive(); queuePlanSave(); });
$("fc_spare").addEventListener("input", () => { recompute(); renderForecast(); });
$("month").addEventListener("input", (e: any) => { fcK = +e.target.value; renderForecast(); });
$("ms").addEventListener("click", (e: any) => { const b = e.target.closest("button[data-k]"); if (!b) return; fcK = +b.dataset.k; $("month").value = fcK; renderForecast(); });
$("play").addEventListener("click", () => {
  if (fcTimer) { clearInterval(fcTimer); fcTimer = null; $("play").textContent = "Play"; return; }
  if (fcK >= MAXK) fcK = 0;
  $("play").textContent = "Pause";
  fcTimer = setInterval(() => { if (fcK >= MAXK) { clearInterval(fcTimer); fcTimer = null; $("play").textContent = "Play"; return; } fcK++; $("month").value = fcK; renderForecast(); }, 400);
});

// bucket editor: edits mutate the plan; structural changes re-render the lists
const byId = <T extends { id: string }>(list: T[], id: string): T | undefined => list.find((x) => x.id === id);
function setField(obj: any, f: string, el: any) {
  if (el.type === "checkbox") obj[f] = el.checked;
  else if (["tier"].includes(f)) obj[f] = Math.round(Number(el.value));
  else if (["weight", "startBalance", "balance", "apr", "minPayment", "amount"].includes(f)) obj[f] = Number(el.value);
  else if (f === "monthlyCap") obj[f] = el.value === "" ? null : Number(el.value);
  else if (f === "color") obj[f] = Number(el.value);
  else if (f === "debtId") obj[f] = el.value || null;
  else obj[f] = el.value;
}
$("bkList").addEventListener("input", (e: any) => {
  const t = e.target, id = t.dataset.bk; if (!id) return;
  const b = byId(plan.buckets, id); if (!b) return;
  if (t.dataset.tf) {
    const th: any = b.thresholds[Number(t.dataset.t)]; if (!th) return;
    if (t.dataset.tf === "value") { const x = Number(t.value); if (th.kind === "amount") th.amount = x; else th.months = x; }
    else if (t.dataset.tf === "debt") th.debtId = t.value;
    else if (t.dataset.tf === "kind") return; // handled on change
  } else if (t.dataset.f) setField(b, t.dataset.f, t);
  planChanged(false);
});
$("bkList").addEventListener("change", (e: any) => {
  const t = e.target, id = t.dataset.bk; if (!id) return;
  const b = byId(plan.buckets, id); if (!b) return;
  if (t.dataset.tf === "kind") {
    const k = t.value, i = Number(t.dataset.t);
    b.thresholds[i] = k === "amount" ? { kind: "amount", amount: 1000 } : k === "months-pay" ? { kind: "months", of: "pay", months: 1 } : k === "months-essentials" ? { kind: "months", of: "essentials", months: 1 } : k === "debt" ? { kind: "debt", debtId: plan.debts[0]?.id ?? "" } : { kind: "runway", months: 3 };
    planChanged(true);
  } else if (t.dataset.f === "tier" || t.dataset.f === "debtId" || t.dataset.f === "color") planChanged(true);
});
$("bkList").addEventListener("click", (e: any) => {
  const btn = e.target.closest("button[data-act]"); if (!btn) return;
  const b = byId(plan.buckets, btn.dataset.bk);
  switch (btn.dataset.act) {
    case "toggle": if (b) {
      const open = !openBuckets.has(b.id), card = btn.closest(".bk") as HTMLElement;
      if (open) openBuckets.add(b.id); else openBuckets.delete(b.id);
      card.classList.toggle("open", open); (card.querySelector(".body") as HTMLElement).hidden = !open;
      btn.setAttribute("aria-expanded", String(open)); btn.querySelector(".more").textContent = open ? "Close" : "Edit";
    } break;
    case "addthr": if (b) { b.thresholds.push({ kind: "amount", amount: 1000 }); planChanged(true); } break;
    case "delthr": if (b) { b.thresholds.splice(Number(btn.dataset.t), 1); planChanged(true); } break;
    case "archive": if (b) { b.archived = !b.archived; planChanged(true); } break;
    case "delete": if (b && !usedBucket(b.id)) { plan.buckets = plan.buckets.filter((x) => x.id !== b.id); plan.events = plan.events.filter((ev) => ev.bucketId !== b.id); planChanged(true); } break;
  }
});
$("addBucket").addEventListener("click", () => {
  const active = plan.buckets.filter((b) => !b.archived), used = new Set(active.map((b) => b.color));
  const color = [...Array(M.PALETTE_SIZE).keys()].find((i) => !used.has(i)) ?? 0;
  const id = uniqueId("new bucket", plan.buckets.map((b) => b.id));
  openBuckets.add(id);
  plan.buckets.push({ id, name: "New bucket", kind: "pot", color, tier: Math.max(0, ...active.map((b) => b.tier)) + 1, weight: 1, thresholds: [{ kind: "amount", amount: 1000 }], monthlyCap: null, countsToRunway: false, debtId: null, market: false, startBalance: 0, archived: false });
  planChanged(true);
  const name = document.querySelector(`input[data-bk="${id}"][data-f="name"]`) as HTMLInputElement | null;
  name?.scrollIntoView({ block: "center" }); name?.select();
});
$("resetPlan").addEventListener("click", () => startOnboarding(true));

// reordering: drag a card by its grip (mouse, pen or touch), or focus the grip and press the arrow keys
const cards = (): HTMLElement[] => [...$("bkList").querySelectorAll(".bk:not(.off)")] as HTMLElement[];
const cardId = (el: HTMLElement): string => el.dataset.card!;
function reorder(id: string, to: number) {
  const next = moveBucket(plan.buckets, id, to);
  if (next === plan.buckets) return;
  plan.buckets = next; planChanged(true);
}
$("bkList").addEventListener("keydown", (e: any) => {
  const id = e.target.dataset?.grip; if (!id || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
  e.preventDefault();
  reorder(id, cards().findIndex((c) => cardId(c) === id) + (e.key === "ArrowUp" ? -1 : 1));
  ([...$("bkList").querySelectorAll("[data-grip]")] as HTMLElement[]).find((g) => g.dataset.grip === id)?.focus();
});
$("bkList").addEventListener("pointerdown", (e: PointerEvent) => {
  const grip = (e.target as HTMLElement).closest<HTMLElement>("[data-grip]"); if (!grip || e.button !== 0) return;
  e.preventDefault();
  const id = grip.dataset.grip!, list: HTMLElement = $("bkList"), card = grip.closest<HTMLElement>(".bk")!;
  // cards shrink to their first row while dragging, so the whole order fits on screen; keep the grabbed one under the pointer
  const before = grip.getBoundingClientRect().top;
  list.classList.add("sorting"); card.classList.add("lifted");
  window.scrollBy(0, grip.getBoundingClientRect().top - before);
  let y = e.clientY, to = -1, frame = 0;
  const mark = () => {
    const others = cards().filter((c) => c !== card);
    to = others.filter((c) => { const r = c.getBoundingClientRect(); return y > r.top + r.height / 2; }).length;
    for (const c of cards()) c.classList.remove("drop-before", "drop-after");
    if (others[to]) others[to]!.classList.add("drop-before"); else others.at(-1)?.classList.add("drop-after");
  };
  const scroll = () => {
    const step = y < 60 ? -12 : y > window.innerHeight - 60 ? 12 : 0;
    if (step) { window.scrollBy(0, step); mark(); }
    frame = requestAnimationFrame(scroll);
  };
  const move = (ev: PointerEvent) => { y = ev.clientY; mark(); };
  const end = (drop: boolean) => {
    cancelAnimationFrame(frame);
    window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancel); window.removeEventListener("keydown", key);
    list.classList.remove("sorting"); card.classList.remove("lifted");
    for (const c of cards()) c.classList.remove("drop-before", "drop-after");
    if (drop && to >= 0) reorder(id, to);
  };
  const up = () => end(true), cancel = () => end(false), key = (ev: KeyboardEvent) => { if (ev.key === "Escape") end(false); };
  window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", cancel); window.addEventListener("keydown", key);
  frame = requestAnimationFrame(scroll);
});
$("debtList").addEventListener("input", (e: any) => { const t = e.target, d = byId(plan.debts, t.dataset.dt); if (!d || !t.dataset.f) return; setField(d, t.dataset.f, t); planChanged(false); });
$("debtList").addEventListener("click", (e: any) => {
  const btn = e.target.closest("button[data-act]"); if (!btn) return; const d = byId(plan.debts, btn.dataset.dt); if (!d) return;
  if (btn.dataset.act === "debtarchive") { d.archived = !d.archived; planChanged(true); }
  else if (btn.dataset.act === "debtdelete") {
    if (plan.buckets.some((b) => b.debtId === d.id || b.thresholds.some((t) => t.kind === "debt" && t.debtId === d.id))) { toast("Unlink the buckets that use this debt first"); return; }
    plan.debts = plan.debts.filter((x) => x.id !== d.id); planChanged(true);
  }
});
$("addDebt").addEventListener("click", () => { plan.debts.push({ id: uniqueId("new debt", plan.debts.map((d) => d.id)), name: "New debt", balance: 0, apr: 0, minPayment: 0, archived: false }); planChanged(true); });
$("evList").addEventListener("input", (e: any) => { const t = e.target, ev = byId(plan.events, t.dataset.ev); if (!ev || !t.dataset.f) return; setField(ev, t.dataset.f, t); planChanged(false); });
$("evList").addEventListener("change", (e: any) => { if (e.target.dataset.f === "kind") { const ev = byId(plan.events, e.target.dataset.ev); if (ev) { ev.bucketId = ev.kind === "expense" ? (plan.buckets.find((b) => !b.archived)?.id ?? null) : null; } planChanged(true); } });
$("evList").addEventListener("click", (e: any) => { const btn = e.target.closest("button[data-act]"); if (btn && btn.dataset.act === "evdelete") { plan.events = plan.events.filter((x) => x.id !== btn.dataset.ev); planChanged(true); } });
$("addEvent").addEventListener("click", () => {
  const src = plan.buckets.find((b) => !b.archived && b.kind === "pot") ?? plan.buckets.find((b) => !b.archived);
  plan.events.push({ id: uniqueId("one off", plan.events.map((x) => x.id)), month: keyOf(idx(nowKey) + 1), kind: "expense", bucketId: src?.id ?? null, amount: 500, label: "" });
  planChanged(true);
});

// sign-in, password and tip handlers
$("loginGo").addEventListener("click", async () => {
  const err = await authPost("/api/auth/login", { username: $("user").value, password: $("pw").value });
  if (err) { $("loginMsg").textContent = err; return; }
  $("pw").value = ""; $("loginMsg").textContent = ""; await boot();
});
for (const id of ["user", "pw"]) $(id).addEventListener("keydown", (e: any) => { if (e.key === "Enter") $("loginGo").click(); });
$("setupGo").addEventListener("click", async () => {
  const name = $("user1").value.trim(), a = $("pw1").value, b = $("pw2").value;
  if (!name) { $("setupMsg").textContent = "Choose a username."; return; }
  if (a.length < 10) { $("setupMsg").textContent = "Use at least 10 characters. A few random words is a good password."; return; }
  if (a !== b) { $("setupMsg").textContent = "The two passwords do not match."; return; }
  const err = await authPost("/api/auth/setup", { username: name, password: a });
  if (err) { $("setupMsg").textContent = err; return; }
  $("pw1").value = ""; $("pw2").value = ""; $("setupMsg").textContent = ""; await boot();
});
$("pw2").addEventListener("keydown", (e: any) => { if (e.key === "Enter") $("setupGo").click(); });
$("logout").addEventListener("click", async () => { await authPost("/api/auth/logout", {}); await boot(); });
$("pwChange").addEventListener("click", async () => {
  const cur = $("pw_cur").value, name = $("user_new").value.trim(), n1 = $("pw_new").value;
  if (!name && !n1) { $("pwMsg").textContent = "Type a new username or password first."; return; }
  if (n1 && n1.length < 10) { $("pwMsg").textContent = "Use at least 10 characters."; return; }
  const err = await authPost("/api/auth/password", { current: cur, username: name, password: n1 });
  $("pwMsg").textContent = err || "Saved. Other browsers are signed out.";
  if (!err) { for (const id of ["pw_cur", "user_new", "pw_new"]) $(id).value = ""; signIn = { ...signIn, passwordSet: true, usernameSet: signIn.usernameSet || !!name }; renderSignIn(); }
});
$("tipCard").addEventListener("click", (e: any) => {
  if (e.target.closest("#tipGo")) { void tipAction("thanks"); return; }
  const b = e.target.closest("button[data-tip]"); if (b) void tipAction(b.dataset.tip);
});
$("rerunSetup").addEventListener("click", () => startOnboarding(true));
$("dlCsv").addEventListener("click", () => download("/api/export.csv", "downspout-history.csv").catch((x) => toast(x.message)));
$("dlJson").addEventListener("click", () => download("/api/export.json", "downspout-backup.json").catch((x) => toast(x.message)));
$("restoreFile").addEventListener("change", async (e: any) => {
  const f = e.target.files && e.target.files[0]; restoreData = null; $("restoreGo").hidden = true;
  if (!f) return;
  try { const j = JSON.parse(await f.text()); if (j.version !== 2 || !Array.isArray(j.checkins)) throw new Error("not a version 2 backup"); restoreData = j; $("restoreMsg").textContent = `${j.checkins.length} check-ins found. This replaces everything now on the server.`; $("restoreGo").hidden = false; }
  catch (x: any) { $("restoreMsg").textContent = "Not a valid backup: " + x.message; }
});
$("restoreGo").addEventListener("click", async () => {
  if (!restoreData) return;
  try { await api("/api/import", { method: "POST", body: JSON.stringify(restoreData) }); $("restoreMsg").textContent = "Restored."; $("restoreGo").hidden = true; restoreData = null; await load(); }
  catch (x: any) { $("restoreMsg").textContent = "Restore failed: " + x.message; }
});
let rz: any; window.addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(() => { if (tab === "progress") drawCharts(); }, 150); });

fillIncome(); rebuild(); setStatus();
showTab(location.hash.slice(1) || "checkin");
boot();

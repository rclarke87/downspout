/**
 * First-run and "run setup again" flow: one question per screen, a live running total, and a preview of month one
 * computed by the real engine. Produces Answers; the caller turns them into a plan with planFromAnswers().
 */
import * as M from "../shared/model.ts";
import { STYLES, HIGH_APR, planFromAnswers, type Answers, type Style } from "../shared/templates.ts";

const $ = (id: string): any => document.getElementById(id);
const esc = (s: unknown): string => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
const nf = (n: number): string => Math.round(n).toLocaleString("en-GB");

export interface OnboardOpts {
  initial?: Partial<Answers>;
  /** True when re-running over an existing plan: shows a cancel button and a note that history is kept. */
  rerun: boolean;
  onDone: (a: Answers) => void | Promise<void>;
  onCancel: () => void;
}

const BLANK: Answers = { currency: "£", pay: 0, needs: 0, spend: 0, payday: 0, style: "balanced", current: 0, savings: 0, investments: 0, debts: [] };
type StepId = "welcome" | "pay" | "needs" | "spend" | "payday" | "balances" | "debts" | "style" | "split" | "preview";
const STEPS: StepId[] = ["welcome", "pay", "needs", "spend", "payday", "balances", "debts", "style", "split", "preview"];
const PAYDAYS: [number, string][] = [[0, "Last working day"], [1, "1st"], [15, "15th"], [25, "25th"], [28, "28th"]];

export function runOnboarding(o: OnboardOpts): void {
  const a: Answers = { ...BLANK, ...o.initial, debts: (o.initial?.debts ?? []).map((d) => ({ ...d })) };
  let i = 0, busy = false;
  /** The split question only makes sense when the style has a Goals fund and there are savings to divide. */
  const steps = (): StepId[] => STEPS.filter((s) => s !== "split" || (STYLES[a.style].goalsTarget > 0 && a.savings > 0));
  const step = (): StepId => steps()[i]!;
  const root = $("onboard");
  root.hidden = false;
  document.body.classList.add("ob-open");

  const spare = (): number => a.pay - a.needs - a.spend - a.debts.reduce((s, d) => s + d.minPayment, 0);
  const cur = (): string => a.currency;
  const num = (el: any): number => { const x = parseFloat(el?.value ?? ""); return Number.isFinite(x) && x >= 0 ? x : 0; };

  function field(id: string, label: string, value: number, hint = ""): string {
    return `<label class="ob-f" for="${id}"><span>${esc(label)}</span><span class="ob-in"><b>${esc(cur())}</b><input id="${id}" type="number" min="0" step="any" inputmode="decimal" value="${value || ""}" placeholder="0"></span>${hint ? `<small>${esc(hint)}</small>` : ""}</label>`;
  }
  const live = (): string => {
    if (i < 2 || i > 4) return "";
    const s = spare();
    return `<div class="ob-live ${s < 0 ? "neg" : ""}"><span>Left over each month to put to work</span><b class="num">${s < 0 ? "−" : ""}${esc(cur())}${nf(Math.abs(s))}</b>${s < 0 ? "<small>That is negative: costs are higher than pay. Check the figures, or carry on and fix them in Settings.</small>" : ""}</div>`;
  };

  const debtField = (f: string, label: string, attrs: string): string => `<label><span>${label}</span><input data-df="${f}" ${attrs}></label>`;

  const splitText = (): string => {
    const g = Math.min(a.goalsSaved ?? 0, a.savings);
    return `Emergency fund <b class="num">${esc(cur())}${nf(a.savings - g)}</b> · Goals fund <b class="num">${esc(cur())}${nf(g)}</b>`;
  };

  function body(): string {
    switch (step()) {
      case "welcome": return `
        <h1>Let's set up your downspout.</h1>
        <p class="lead">Spare money runs downhill, so aim it. Each payday, whatever is left after your costs (your <b>flow</b>) pours into your buckets in the order you choose: buffer first, then debt, then emergency fund, then the Freedom fund. Downspout tells you what to move each month and puts a date on each one.</p>
        <p class="lead"><b>It is not a budgeting app.</b> It does not track what you buy. It decides where your <i>surplus</i> goes. About 90 seconds to set up, and you can change everything later.</p>
        <div class="ob-cur"><span>Your currency</span>${["£", "$", "€"].map((c) => `<button type="button" class="chipb" data-cur="${c}" aria-pressed="${a.currency === c}">${c}</button>`).join("")}<input id="ob_cur" type="text" maxlength="3" value="${["£", "$", "€"].includes(a.currency) ? "" : esc(a.currency)}" placeholder="other" aria-label="Other currency symbol"></div>`;
      case "pay": return `<h1>What lands in your account each month?</h1><p class="lead">Your take-home pay, after tax and pension. Use a typical month.</p>${field("ob_pay", "Take-home pay per month", a.pay)}`;
      case "needs": return `<h1>What do you have to pay?</h1><p class="lead">The things you cannot skip: rent or mortgage, bills, food, transport, insurance. Not debt repayments (you add those soon). Round figures are fine.</p>${field("ob_needs", "Essential costs per month", a.needs, a.pay > 0 ? `${Math.round((a.needs / a.pay) * 100)}% of your pay` : "")}`;
      case "spend": return `<h1>And everything else?</h1><p class="lead">Eating out, hobbies, subscriptions, the lot. This is your spending money. Downspout does not track it, it just sets it aside.</p>${field("ob_spend", "Spending money per month", a.spend, a.pay > 0 ? `${Math.round((a.spend / a.pay) * 100)}% of your pay` : "")}`;
      case "payday": return `<h1>When are you paid?</h1><p class="lead">So the check-in can tell you when to do it.</p><div class="ob-chips">${PAYDAYS.map(([d, l]) => `<button type="button" class="chipb" data-pd="${d}" aria-pressed="${a.payday === d}">${l}</button>`).join("")}<label class="chipb other">Day <input id="ob_pd" type="number" min="1" max="31" value="${PAYDAYS.some(([d]) => d === a.payday) ? "" : a.payday}" aria-label="Day of month"></label></div>`;
      case "balances": return `<h1>What is in your accounts today?</h1><p class="lead">Rough numbers are fine. The first check-in corrects them.</p><p class="note">Downspout sorts money into <b>buckets</b>, which do not have to match your accounts. If you have several savings accounts, add them together. You can share savings out between buckets in a moment.</p><div class="ob-grid">${field("ob_cur_acc", "Current account", a.current, "Day-to-day money")}${field("ob_sav", "Savings", a.savings, "Cash set aside, easy to reach")}${field("ob_inv", "Investments", a.investments, "Index funds, pension you track, anything long-term")}</div>`;
      case "debts": return `<h1>Do you owe anything?</h1><p class="lead">Cards, loans, a car. Skip mortgage and student loans unless you want to pay them down faster. Debts above ${HIGH_APR}% APR are cleared before the emergency fund fills; cheaper ones wait until after it.</p><p class="note">The <b>minimum monthly payment</b> is the least your lender makes you pay each month (it is on your statement, or it is your fixed loan instalment). Downspout counts it as a cost. Spare money for that debt is on top of it, saved until it can clear the balance in one go.</p><div id="ob_debts">${a.debts.map((d, k) => `<div class="ob-debt" data-k="${k}">${debtField("name", "Name", `type="text" value="${esc(d.name)}" placeholder="Credit card"`)}${debtField("balance", "Amount owed", `type="number" min="0" step="any" value="${d.balance || ""}" placeholder="0"`)}${debtField("apr", "Interest (APR %)", `type="number" min="0" max="100" step="any" value="${d.apr || ""}" placeholder="0"`)}${debtField("minPayment", "Minimum monthly payment", `type="number" min="0" step="any" value="${d.minPayment || ""}" placeholder="0"`)}<button type="button" data-delk="${k}" aria-label="Remove debt">✕</button></div>`).join("") || '<p class="note">No debts. Nice.</p>'}</div><button type="button" id="ob_adddebt">Add a debt</button>`;
      case "style": return `<h1>How do you want to run it?</h1><p class="lead">Three starting points. They differ only in numbers, and you can change every one afterwards.</p><div class="ob-styles">${(Object.keys(STYLES) as Style[]).map((k) => `<button type="button" class="ob-style" data-style="${k}" aria-pressed="${a.style === k}"><b>${STYLES[k].label}</b><span>${esc(STYLES[k].blurb)}</span></button>`).join("")}</div>`;
      case "split": return `<h1>What are your savings for?</h1><p class="lead">You have ${esc(cur())}${nf(a.savings)} in savings. One account can hold money for more than one bucket. How much of it is already put by for goals, such as a holiday or a car?</p>${field("ob_goals", "Of that, for goals", a.goalsSaved ?? 0, "Leave at 0 if it is all for emergencies")}<p class="ob-split" id="ob_split">${splitText()}</p>`;
      case "preview": return previewHtml();
    }
  }

  function previewHtml(): string {
    const plan = planFromAnswers(a), m = M.buildModel(plan);
    M.setCurrency(a.currency);
    const st = M.startState(m), free = M.planSpare(m);
    const [after, al] = M.step(m, st, free, null).slice(0, 2) as [M.State, M.Alloc];
    const rows = m.buckets.map((b) => {
      const to = al.to[b.id] ?? 0, tgt = M.targetOf(m, after, b), bal = after.bal[b.id] ?? 0;
      const cleared = !!b.debtId && (al.payoffs[b.debtId] ?? 0) > 0;
      const w = cleared ? 100 : tgt ? Math.min(100, (bal / tgt) * 100) : 0;
      return `<div class="ob-pour" style="--c:var(--c${b.color})"><i></i><span class="n"><small>Priority ${b.tier}</small>${esc(b.name)}</span><span class="amt num">${to > 0.5 ? "+" + esc(cur()) + nf(to) : "–"}</span>${tgt !== null || cleared ? `<span class="bar"><b style="width:${w.toFixed(1)}%"></b></span>` : '<span class="bar sink"><b style="width:100%"></b></span>'}<small class="sub">${cleared ? "Debt paid off in full this month" : tgt !== null ? `${esc(cur())}${nf(bal)} of ${esc(cur())}${nf(tgt)}` : "Takes whatever is left"}</small></div>`;
    }).join("");
    const rwTh = plan.buckets.flatMap((b) => b.thresholds).find((t) => t.kind === "runway");
    return `<h1>Here is your first month.</h1><p class="lead">${esc(cur())}${nf(Math.max(0, free))} is free after costs, spending and minimum debt payments. It pours in priority order: each bucket fills to its limit, then the rest flows on.</p><div class="ob-pours">${rows}</div>${rwTh ? `<p class="note">Your emergency fund targets ${rwTh.kind === "runway" ? rwTh.months : ""} months of essentials.</p>` : ""}<p class="note">${o.rerun ? "Your check-in history is kept. Buckets that history uses are archived rather than deleted." : "Nothing is sent anywhere. This lives on your server."} Everything here is editable under Buckets and Settings.</p>`;
  }

  function collect(): void {
    switch (step()) {
      case "welcome": { const t = ($("ob_cur")?.value ?? "").trim(); if (t) a.currency = t.slice(0, 3); break; }
      case "pay": a.pay = num($("ob_pay")); break;
      case "needs": a.needs = num($("ob_needs")); break;
      case "spend": a.spend = num($("ob_spend")); break;
      case "payday": { const t = num($("ob_pd")); if (t >= 1 && t <= 31) a.payday = Math.round(t); break; }
      case "balances": a.current = num($("ob_cur_acc")); a.savings = num($("ob_sav")); a.investments = num($("ob_inv")); break;
      case "debts": a.debts = [...document.querySelectorAll<HTMLElement>("#ob_debts .ob-debt")].map((r) => {
        const v = (f: string): any => (r.querySelector(`[data-df="${f}"]`) as HTMLInputElement | null)?.value ?? "";
        return { name: String(v("name")).trim(), balance: Math.max(0, parseFloat(v("balance")) || 0), apr: Math.min(100, Math.max(0, parseFloat(v("apr")) || 0)), minPayment: Math.max(0, parseFloat(v("minPayment")) || 0) };
      }).filter((d) => d.balance > 0); break;
      case "split": a.goalsSaved = num($("ob_goals")); break;
      default: break;
    }
  }
  const valid = (): string => {
    const s = step();
    if (s === "pay" && a.pay <= 0) return "Enter your monthly take-home pay to continue.";
    if (s === "split" && (a.goalsSaved ?? 0) > a.savings) return `That is more than the ${cur()}${nf(a.savings)} you have in savings.`;
    return "";
  };

  function render(msg = ""): void {
    const last = i === steps().length - 1, first = i === 0;
    root.innerHTML = `<div class="ob-card" role="dialog" aria-modal="true" aria-label="Set up Downspout">
      <div class="ob-top"><span class="ob-prog" aria-hidden="true">${steps().map((_, k) => `<i class="${k <= i ? "on" : ""}"></i>`).join("")}</span>${o.rerun ? '<button type="button" id="ob_cancel">Cancel</button>' : ""}</div>
      <div class="ob-body" id="ob_body">${body()}</div>${live()}
      <p class="ob-msg" id="ob_msg" role="alert">${esc(msg)}</p>
      <div class="ob-nav">${first ? "<span></span>" : '<button type="button" id="ob_back">Back</button>'}<button type="button" class="primary" id="ob_next"${busy ? " disabled" : ""}>${last ? (busy ? "Saving…" : o.rerun ? "Apply this setup" : "Start using Downspout") : first ? "Let's go" : "Continue"}</button></div></div>`;
    const inp = root.querySelector("input[type=number], input[type=text]") as HTMLInputElement | null;
    if (inp && !["welcome", "payday"].includes(step())) inp.focus();
  }

  const refreshLive = () => { const el = root.querySelector(".ob-live"); if (el) el.outerHTML = live(); else if (i >= 2 && i <= 4) { collect(); render(); } };
  async function next(): Promise<void> {
    collect();
    const bad = valid();
    if (bad) { render(bad); return; }
    if (i < steps().length - 1) { i++; render(); return; }
    busy = true; render();
    try { await o.onDone({ ...a, debts: a.debts.map((d) => ({ ...d })) }); close(); }
    catch (e: any) { busy = false; render("Could not save: " + (e?.message ?? e)); }
  }
  function close(): void { root.hidden = true; root.innerHTML = ""; document.body.classList.remove("ob-open"); }

  root.onclick = (e: any) => {
    const t = e.target.closest("button"); if (!t) return;
    if (t.id === "ob_next") void next();
    else if (t.id === "ob_back") { collect(); i = Math.max(0, i - 1); render(); }
    else if (t.id === "ob_cancel") { close(); o.onCancel(); }
    else if (t.dataset.cur) { a.currency = t.dataset.cur; const f = $("ob_cur"); if (f) f.value = ""; root.querySelectorAll("[data-cur]").forEach((b: any) => b.setAttribute("aria-pressed", String((b as HTMLElement).dataset.cur === a.currency))); }
    else if (t.dataset.pd !== undefined) { a.payday = Number(t.dataset.pd); const f = $("ob_pd"); if (f) f.value = ""; root.querySelectorAll("[data-pd]").forEach((b: any) => b.setAttribute("aria-pressed", String((b as HTMLElement).dataset.pd === String(a.payday)))); }
    else if (t.dataset.style) { a.style = t.dataset.style as Style; root.querySelectorAll("[data-style]").forEach((b: any) => b.setAttribute("aria-pressed", String((b as HTMLElement).dataset.style === a.style))); }
    else if (t.id === "ob_adddebt") { collect(); a.debts.push({ name: "", balance: 0, apr: 0, minPayment: 0 }); render(); }
    else if (t.dataset.delk !== undefined) { collect(); a.debts.splice(Number(t.dataset.delk), 1); render(); }
  };
  root.oninput = (e: any) => {
    if (e.target.id === "ob_cur") { a.currency = e.target.value.trim().slice(0, 3) || "£"; root.querySelectorAll("[data-cur]").forEach((b: any) => b.setAttribute("aria-pressed", String((b as HTMLElement).dataset.cur === a.currency))); }
    else if (e.target.id === "ob_pd") { root.querySelectorAll("[data-pd]").forEach((b: any) => b.setAttribute("aria-pressed", "false")); }
    else if (e.target.id === "ob_goals") { a.goalsSaved = num(e.target); $("ob_split").innerHTML = splitText(); $("ob_msg").textContent = ""; }
    else if (["ob_pay", "ob_needs", "ob_spend"].includes(e.target.id)) {
      const k = { ob_pay: "pay", ob_needs: "needs", ob_spend: "spend" }[e.target.id as string] as "pay" | "needs" | "spend";
      a[k] = num(e.target); const f = e.target.closest(".ob-f")?.querySelector("small"); if (f && k !== "pay" && a.pay > 0) f.textContent = `${Math.round((a[k] / a.pay) * 100)}% of your pay`;
      refreshLive();
    }
  };
  root.onkeydown = (e: any) => { if (e.key === "Enter" && e.target.tagName !== "BUTTON") { e.preventDefault(); void next(); } else if (e.key === "Escape" && o.rerun) { close(); o.onCancel(); } };
  render();
}

/**
 * Browser smoke test. Starts the real server on a random port with a temporary database,
 * drives the real UI in headless Chromium over the DevTools protocol, and fails on any
 * console error. Run: bun run scripts/smoke.ts [screenshot-dir]
 */
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/server/index.ts";
import { CLIENT, startMockOidc } from "../tests/mock-oidc.ts";

const shotDir = process.argv[2];
const dir = mkdtempSync(join(tmpdir(), "mb-smoke-"));
const { server, stop } = createServer({ port: 0, dataDir: join(dir, "data"), distDir: "dist", hostname: "127.0.0.1" });
const base = `http://127.0.0.1:${server.port}`;
const debugPort = 9300 + Math.floor(Math.random() * 500);
const chrome = Bun.spawn(["chromium", "--headless=new", "--disable-gpu", `--remote-debugging-port=${debugPort}`, `--user-data-dir=${join(dir, "profile")}`, "--window-size=1280,2400", "about:blank"], { stdout: "ignore", stderr: "ignore" });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok: boolean, what: string, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : "  " + extra}`); if (!ok) failures++; };

async function main() {
  let target: { webSocketDebuggerUrl: string } | null = null;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    try { target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: "PUT" })).json() as { webSocketDebuggerUrl: string }; } catch { /* not up yet */ }
  }
  if (!target) throw new Error("chromium did not start");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let id = 0; const pending = new Map<number, (v: any) => void>(); const errors: string[] = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(String(m.data));
    if (d.id && pending.has(d.id)) { pending.get(d.id)!(d); pending.delete(d.id); }
    if (d.method === "Runtime.exceptionThrown") errors.push("exception: " + (d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text));
    if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") errors.push("console.error: " + d.params.args.map((a: any) => a.value ?? a.description).join(" "));
    if (d.method === "Log.entryAdded" && d.params.entry.level === "error") errors.push("log: " + d.params.entry.text + " " + (d.params.entry.url ?? ""));
  };
  const send = (method: string, params: object = {}) => new Promise<any>((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expression: string) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? "eval failed"); return r.result?.result?.value; };
  await send("Page.enable"); await send("Runtime.enable"); await send("Log.enable");
  const go = async (url: string) => { await send("Page.navigate", { url }); await sleep(900); };
  const type = (sel: string, value: string) => ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event("input",{bubbles:true}));return true})()`);
  const click = (sel: string) => ev(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const text = async (sel: string) => String(await ev(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? ""`)).toLowerCase();
  const count = (sel: string) => ev(`document.querySelectorAll(${JSON.stringify(sel)}).length`) as Promise<number>;
  const state = async () => await ev(`fetch("/api/state").then(r=>r.json())`) as { checkins: any[]; plan: any };
  const shot = async (name: string) => { if (!shotDir) return; mkdirSync(shotDir, { recursive: true }); await send("Page.bringToFront"); const r = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(shotDir, name), Buffer.from(r.result.data, "base64")); };
  const waitState = async (ok: (s: { checkins: any[]; plan: any }) => boolean) => { let s = await state(); for (let i = 0; i < 25 && !ok(s); i++) { await sleep(200); s = await state(); } return s; };
  const setMonth = (k: string) => ev(`(()=>{const m=document.querySelector("#ci_month");m.value="${k}";m.dispatchEvent(new Event("change",{bubbles:true}))})()`);
  const hash = async (h: string) => { await ev(`location.hash=${JSON.stringify(h)}`); await sleep(350); };
  // 0) first run: create a password, then walk the onboarding
  await go(base + "/");
  if (process.env.SMOKE_DEBUG) console.log("page errors:", errors);
  check(await ev(`!document.querySelector("#setup").hidden && document.querySelector("#app").hidden`) === true, "first visit asks for a password, not the app");
  await shot("00-setup.png");
  await type("#pw1", "smoke test password"); await type("#pw2", "smoke test password"); await click("#setupGo"); await sleep(200);
  check((await text("#setupMsg")).includes("username"), "setup will not continue without a username");
  await type("#user1", "sam"); await type("#pw1", "short"); await type("#pw2", "short"); await click("#setupGo"); await sleep(200);
  check((await text("#setupMsg")).includes("at least 10"), "a short password is refused in the page");
  await type("#pw1", "smoke test password"); await type("#pw2", "smoke test password"); await click("#setupGo"); await sleep(1200);
  check(await ev(`!document.querySelector("#onboard").hidden`) === true, "after the password, onboarding opens");
  const next = async () => { await click("#ob_next"); await sleep(160); };
  const ob = async (id: string, v: string) => { await type("#" + id, v); await sleep(60); };
  await shot("01-onboard-welcome.png");
  await click('[data-cur="$"]'); await next();                     // currency $, then pay
  await next(); check((await text("#ob_msg")).includes("take-home"), "onboarding will not continue without a take-home figure");
  await ob("ob_pay", "4000"); await next();                          // needs
  await ob("ob_needs", "1800"); await next();                        // spend
  await ob("ob_spend", "600");
  check((await text(".ob-live")).includes("$1,600"), "the running total shows what is left over", await text(".ob-live"));
  await shot("02-onboard-live.png");
  await next(); await click('[data-pd="1"]'); await next();          // payday 1st, balances
  await ob("ob_cur_acc", "4000"); await ob("ob_sav", "3000"); await ob("ob_inv", "10000"); await next();
  await click("#ob_adddebt"); await sleep(100);
  await ev(`(()=>{const set=(f,v)=>{const e=document.querySelector('#ob_debts [data-df="'+f+'"]');e.value=v};set("name","Card");set("balance","1500");set("apr","19.9");set("minPayment","45")})()`);
  await shot("02b-onboard-debts.png");
  await next(); await click('[data-style="balanced"]'); await shot("03-onboard-style.png"); await next();
  await ob("ob_goals", "5000"); await next();
  check((await text("#ob_msg")).includes("more than"), "goals money cannot exceed savings");
  await ob("ob_goals", "1000");
  check((await text("#ob_split")).includes("$2,000") && (await text("#ob_split")).includes("$1,000"), "savings are shared between emergency and goals", await text("#ob_split"));
  await shot("03b-onboard-split.png"); await next();
  check((await text("#ob_body")).includes("first month") && (await count(".ob-pour")) === 5, "the preview pours into five buckets", String(await count(".ob-pour")));
  await sleep(1400);
  await shot("04-onboard-preview.png");
  await next(); await sleep(800);
  check(await ev(`document.querySelector("#onboard").hidden`) === true, "finishing onboarding closes it");
  let st0 = await state();
  check(st0.plan.config.currency === "$" && st0.plan.config.payday === 1 && st0.plan.debts.length === 1 && st0.plan.buckets.length === 5, "the onboarding answers became the saved plan");
  const start = (id: string) => st0.plan.buckets.find((b: any) => b.id === id)?.startBalance;
  check(start("emergency") === 2000 && start("goals") === 1000, "the savings split is saved", `${start("emergency")}/${start("goals")}`);
  check((await text("#status")).includes("saved on the server"), "page reaches the server");
  check((await text("#ciOut")).includes("move the money"), "check-in output renders");
  check(await count("#ciForm input") === 7, "five bucket boxes, one debt box and the due box");
  await shot("05-checkin.png");


  // 1) baseline month: starting figures, nothing to move, mark done
  await setMonth("2026-11"); await sleep(100);
  check((await text("#ciOut")).includes("nothing to move"), "baseline month: nothing to move", (await text("#ciOut")).slice(0, 200));
  await click("#ciDone"); await sleep(400);
  let st = await state();
  check(st.checkins.length === 1 && st.checkins[0].done === true && st.checkins[0].schema === 2, "baseline saved as done on the server");

  // 2) next month: float required; typing it gives a verdict; save a draft
  await click("#ci_next"); await sleep(100);
  check((await text("#ciOut")).includes("balance and the moves appear"), "next month asks for the current account");
  await type("#ci_b_float", "3000"); await sleep(100);
  const out = await text("#ciOut");
  check(out.includes("move") , "verdict shows new money and plan comparison", out.slice(0, 300));
  await click("#ciDraft"); await sleep(400);
  st = await state();
  check(st.checkins.length === 2 && st.checkins[1].done === false, "draft saved and flagged as a draft");
  await go(base + "/"); await setMonth("2026-12"); await sleep(200);
  check((await text("#ciBanner")).includes("draft"), "draft survives a reload", await text("#ciBanner"));
  check(await ev(`document.querySelector("#ci_b_float").value`) === "3000", "typed balance is restored from the saved draft");

  // 3) buckets tab: change the float's overflow point so transfers appear
  await hash("buckets");
  check(await count("#bkList .bk") === 5, "buckets tab lists the five buckets");
  check(await count("#bkList .bk.open") === 0 && (await text("#bkList")).includes("never full"), "buckets start closed, with their rule in one line", await text("#bkList"));
  await shot("03a-buckets-closed.png");
  await click('[data-act="toggle"][data-bk="float"]'); await sleep(100);
  check(await ev(`!document.querySelector("#bkb-float").hidden && document.querySelector('[data-act="toggle"][data-bk="float"]').getAttribute("aria-expanded")==="true"`) === true, "selecting a bucket opens its form");
  await type('[data-bk="float"][data-tf="value"]', "0.1");
  st = await waitState((s) => s.plan.buckets[0].thresholds[0].months === 0.1);
  check(st.plan.buckets[0].thresholds[0].months === 0.1, "changing a threshold is saved to the server", JSON.stringify(st.plan.buckets[0].thresholds));
  check((await text('[data-sum="float"]')).includes("0.1 months of pay"), "the one-line summary follows the edit", await text('[data-sum="float"]'));
  await shot("03a-buckets-open.png");
  check((await text("#planStatus")).includes("saved"), "the editor says it saved", await text("#planStatus"));

  // 3b) buckets can be reordered by dragging the handle (real mouse input) and with the arrow keys
  const order = (s: { plan: any }) => s.plan.buckets.filter((b: any) => !b.archived).map((b: any) => `${b.id}:${b.tier}`).join(" ");
  const original = order(await state());
  const centre = async (sel: string) => await ev(`(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`) as { x: number; y: number };
  const mouse = (type: string, x: number, y: number) => send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
  await ev(`document.querySelector('[data-grip="emergency"]').scrollIntoView({block:"center"})`);
  const from = await centre('[data-grip="emergency"]');
  await mouse("mousePressed", from.x, from.y); await sleep(150);
  const top = await centre('[data-grip="float"]');
  await mouse("mouseMoved", top.x, top.y - 12); await sleep(150);
  await shot("03c-dragging.png");
  await mouse("mouseReleased", top.x, top.y - 12);
  let moved = await waitState((s) => order(s).startsWith("emergency:1"));
  check(order(moved).startsWith("emergency:1 float:2"), "dragging a bucket to the top makes it priority 1", order(moved));
  await ev(`document.querySelector('[data-grip="emergency"]').focus()`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
  moved = await waitState((s) => order(s).startsWith("float:1 emergency:2"));
  check(order(moved).startsWith("float:1 emergency:2"), "the arrow keys move a bucket too", order(moved));
  check(await ev(`document.activeElement?.dataset.grip`) === "emergency", "focus stays on the moved bucket's handle");
  await go(base + "/#buckets");
  check(await ev(`document.querySelectorAll("#bkList .bk")[1].dataset.card`) === "emergency", "the new order survives a reload");
  check(order(await state()) !== original, "the saved order differs from the starting one");

  // 4) add a bucket, give it a name and a limit, and see it in the check-in
  await click("#addBucket"); await sleep(200);
  check(await count("#bkList .bk") === 6, "add bucket creates a sixth card");
  await ev(`(()=>{const c=[...document.querySelectorAll("#bkList .bk")].pop(); const i=c.querySelector('[data-f="name"]'); i.value="Holiday"; i.dispatchEvent(new Event("input",{bubbles:true})); const l=c.querySelector('[data-f="monthlyCap"]'); l.value="100"; l.dispatchEvent(new Event("input",{bubbles:true}));})()`);
  st = await waitState((s) => s.plan.buckets.some((b: any) => b.name === "Holiday" && b.monthlyCap === 100));
  const holiday = st.plan.buckets.find((b: any) => b.name === "Holiday");
  check(!!holiday && holiday.monthlyCap === 100, "the new bucket is saved with its monthly cap");
  check((await text("#bkList")).includes("accepts at most $100 a month"), "the editor reads the rule back in words");
  await hash("checkin");
  check(await count("#ciForm input") === 8, "the check-in has a box for the new bucket");

  // 5) transfers checklist gates "done"
  await type("#ci_b_float", "3000"); await sleep(100);
  const ticks = await count("#ciOut input[data-tick]");
  check(ticks >= 1, "transfers checklist appears once the float is full", await text("#ciOut"));
  check(await ev(`document.querySelector("#ciDone").disabled`) === true, "mark done is disabled until every transfer is ticked");
  for (let i = 0; i < ticks; i++) { await ev(`(()=>{const b=document.querySelector("#ciOut input[data-tick]:not(:checked)");if(b){b.checked=true;b.dispatchEvent(new Event("change",{bubbles:true}))}})()`); await sleep(50); }
  check(await ev(`document.querySelector("#ciDone").disabled`) === false, "mark done enables after ticking");
  await click("#ciDone"); await sleep(400);
  st = await state();
  const dec = st.checkins.find((c: any) => c.month === "2026-12");
  check(!!dec && dec.done === true && dec.ticks.length >= 1 && holiday.id in dec.after.balances, "done check-in stores its ticks and the new bucket's balance");
  await shot("02-checkin-transfers.png");

  // 6) a bucket used by check-ins cannot be deleted from the editor
  await hash("buckets");
  await click('[data-act="toggle"][data-bk="emergency"]'); await sleep(100);
  check((await text("#bkList")).includes("used by saved check-ins"), "a bucket with history can be archived but not deleted");

  // 7) one-offs and debts
  await click("#addEvent");
  st = await waitState((s) => s.plan.events.length === 1);
  check(st.plan.events.length === 1 && st.plan.events[0].kind === "expense", "a planned one-off expense is saved");
  await click("#addDebt");
  st = await waitState((s) => s.plan.debts.length === 2);
  check(st.plan.debts.length === 2, "a second debt can be added");
  await shot("03-buckets.png");

  // 8) progress + forecast render with real charts for every bucket and debt
  await hash("progress");
  check(await count("#tab-progress svg") >= 9, "progress draws a chart per bucket, per debt, the runway and net worth", String(await count("#tab-progress svg")));
  check((await text("#tab-progress")).includes("milestones") && (await text("#tab-progress")).includes("history"), "milestones and history render");
  check(await ev(`getComputedStyle(document.getElementById("tab-checkin")).display`) === "none", "check-in section is hidden while Progress is showing");
  check(await ev(`getComputedStyle(document.getElementById("login")).display`) === "none", "login panel is hidden when not needed");
  await shot("04-progress.png");
  await hash("forecast");
  check(await count("#buckets .bucket") === 8, "forecast shows a tank per bucket and per debt", String(await count("#buckets .bucket")));
  await shot("05-forecast.png");

  // 9) delete flow, reset and export
  await hash("progress");
  await click('[data-del="2026-12"]'); await sleep(100);
  await click('[data-del="2026-12"][data-confirm="1"]'); await sleep(400);
  st = await state();
  check(st.checkins.length === 1, "delete needs a confirm click and then removes the month");
  await hash("buckets");
  await click("#resetPlan"); await sleep(200);
  check(await ev(`!document.querySelector("#onboard").hidden`) === true && (await text(".ob-card")).includes("set up"), "running setup again opens the onboarding with the current figures");
  check(await ev(`document.querySelector("#ob_cur")&&true`) === true, "the welcome step is shown first");
  for (let i = 0; i < 12 && await ev(`!document.querySelector("#onboard").hidden`); i++) { await next(); if (i === 7) await sleep(500); }
  await sleep(500);
  st = await state();
  check(st.plan.buckets.filter((b: any) => !b.archived).length === 5 && st.plan.debts.filter((d: any) => !d.archived).length === 1 && st.checkins.length === 1, "re-running setup keeps history and gives five buckets and one debt", JSON.stringify(st.plan.buckets.map((b: any) => [b.id, b.archived])));
  const csv = await ev(`fetch("/api/export.csv").then(r=>r.text())`) as string;
  check(csv.split("\n")[0].startsWith("month,status,net_worth") && csv.split("\n")[0].includes("Emergency fund"), "CSV export has a column per bucket");

  // 10) mobile width: no horizontal overflow on the busiest tabs
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
  let worst = 0;
  for (const h of ["checkin", "buckets", "progress", "forecast"]) { await go(base + "/#" + h); await sleep(300); worst = Math.max(worst, await ev(`document.documentElement.scrollWidth - document.documentElement.clientWidth`) as number); }
  await go(base + "/#buckets"); await sleep(300); await ev(`document.querySelector("#bkList").scrollIntoView()`); await sleep(200); await shot("06-mobile-buckets.png");
  await click('[data-act="toggle"][data-bk="float"]'); await sleep(150); await shot("07-mobile-open.png");
  worst = Math.max(worst, await ev(`document.documentElement.scrollWidth - document.documentElement.clientWidth`) as number);

  check(worst <= 1, "no horizontal scrolling at phone width on any tab", String(worst));

  // 11) sign out, then in again with the username and password
  await send("Emulation.clearDeviceMetricsOverride");
  await go(base + "/"); await click("#logout"); await sleep(500);
  check(await ev(`!document.querySelector("#login").hidden && !document.querySelector("#user").hidden && document.querySelector("#sso").hidden`) === true, "sign-in asks for username and password, with no provider button unless one is set up");
  await shot("08-login.png");
  await type("#user", "sam"); await type("#pw", "smoke test password"); await click("#loginGo"); await sleep(900);
  check(await ev(`!document.querySelector("#app").hidden`) === true, "the username and password sign in");

  // 12) single sign-on. The app is on localhost and the provider on 127.0.0.1, so the browser treats them as different sites.
  const idp = await startMockOidc();
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }), port = probe.port!; await probe.stop(true);
  const sso = createServer({ port, dataDir: join(dir, "sso"), distDir: "dist", hostname: "127.0.0.1", oidc: { issuer: idp.issuer, clientId: CLIENT.id, clientSecret: CLIENT.secret, publicUrl: `http://localhost:${port}`, users: ["sam"], name: "Authentik" } });
  try {
    const visible = (sel: string) => ev(`document.querySelector(${JSON.stringify(sel)}).offsetParent !== null`);
    await go(`http://localhost:${port}/`);
    check(await visible("#ssoGo") === true && await visible("#pw") === false && await visible("#setup") === false, "with single sign-on and no password, only the provider button shows");
    idp.opts.claims = { preferred_username: "eve" };
    await click("#ssoGo"); await sleep(1300);
    check((await text("#loginMsg")).includes("not on this server") && await visible("#app") === false, "someone not on the list is turned away with a reason", await text("#loginMsg"));
    check(await ev("location.search") === "", "the problem code is tidied from the address");
    idp.opts.claims = {};
    await click("#ssoGo"); await sleep(1500);
    check(await ev(`fetch("/api/state").then(r=>r.status)`) === 200 && await ev(`!document.querySelector("#onboard").hidden`) === true, "the provider signs an allowed person in and setup opens");
    check(await ev(`fetch("/api/auth/password",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:"sam",password:"a second way in"})}).then(r=>r.status)`) === 200, "a signed-in person can add a password");
    await ev(`fetch("/api/auth/logout",{method:"POST"}).then(r=>r.status)`); await go(`http://localhost:${port}/`);
    check(await visible("#ssoGo") === true && await visible("#pw") === true && await visible("#user") === true, "both ways in are offered");
    await shot("09-login-both.png");
  } finally { sso.stop(); idp.stop(); }

  check(errors.length === 0, "no console errors or exceptions", errors.join(" | "));
  ws.close();
}

try { await main(); } catch (e) { console.error("smoke test crashed:", e); failures++; }
chrome.kill(); stop(); rmSync(dir, { recursive: true, force: true });
console.log(failures === 0 ? "\nSMOKE OK" : `\nSMOKE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);

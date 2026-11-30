import { existsSync, statSync } from "node:fs";
import { join, normalize, resolve, sep } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { isMonthKey, type Checkin } from "../shared/model.ts";
import { validatePlan } from "../shared/plan.ts";
import { COOKIE, FailureLimiter, SESSION_MS, hashPassword, newSessionToken, passwordProblem, readCookie, safeEqual, sessionCookie, sha256, verifyPassword } from "./auth.ts";
import { Store } from "./db.ts";
import { exportCsv } from "./export.ts";
import { validateCheckin } from "./validate.ts";

export { exportCsv };

export const KOFI_URL = "https://ko-fi.com/spinstatedev";
export const VERSION: string = pkg.version;

export interface ServerOptions {
  port: number;
  dataDir: string;
  distDir: string;
  /** Optional bearer token accepted on /api/* in addition to the browser session (for scripts and backups). */
  token?: string | null;
  /** Seeds the password on first start if none is set yet. Normally leave unset and set it in the browser. */
  password?: string | null;
  /** Dev only: no authentication at all. */
  insecure?: boolean;
  /** Trust X-Forwarded-* from a reverse proxy (client IP, host, scheme). Turn on only behind one. */
  trustProxy?: boolean;
  /** Show the occasional "buy me a beer" card. Default true. */
  tip?: boolean;
  hostname?: string;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2", ".json": "application/json", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".map": "application/json",
};
const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cache-Control": "no-store",
};
const json = (body: unknown, status = 200, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...SECURITY_HEADERS, ...extra } });

/** Tip-jar rules: ask after the 3rd confirmed check-in, then at most every 60 days; "later" snoozes 60 days, "thanks" a year, "never" for good. */
export interface TipState { snoozeUntil: number; optOut: boolean }
export const TIP_AFTER_CHECKINS = 3;
const DAY = 86_400_000;
export function tipDue(enabled: boolean, doneCount: number, s: TipState | null, now = Date.now()): boolean {
  return enabled && doneCount >= TIP_AFTER_CHECKINS && !s?.optOut && now >= (s?.snoozeUntil ?? 0);
}
export function tipNext(action: string, now = Date.now()): TipState | null {
  if (action === "later") return { snoozeUntil: now + 60 * DAY, optOut: false };
  if (action === "thanks") return { snoozeUntil: now + 365 * DAY, optOut: false };
  if (action === "never") return { snoozeUntil: 0, optOut: true };
  return null;
}

export function createServer(o: ServerOptions) {
  const insecure = !!o.insecure;
  const store = new Store(join(o.dataDir, "downspout.db"));
  const tipEnabled = o.tip !== false;
  const trust = !!o.trustProxy;
  const dist = resolve(o.distDir);
  const limiter = new FailureLimiter();

  const ready = (async () => {
    if (o.password && !store.getPasswordHash()) {
      const bad = passwordProblem(o.password);
      if (bad) throw new Error("DOWNSPOUT_PASSWORD: " + bad);
      store.setPasswordHash(await hashPassword(o.password));
    }
  })();

  const clientIp = (req: Request, srv: { requestIP(r: Request): { address: string } | null }): string => {
    if (trust) { const f = req.headers.get("x-forwarded-for"); if (f) return f.split(",")[0]!.trim(); }
    return srv.requestIP(req)?.address ?? "unknown";
  };
  const isHttps = (req: Request, url: URL): boolean => url.protocol === "https:" || (trust && req.headers.get("x-forwarded-proto") === "https");
  /** Browsers send Origin on cross-site writes; refuse it when it is not this site. */
  const sameOrigin = (req: Request, url: URL): boolean => {
    const origin = req.headers.get("origin");
    if (!origin) return true;
    const host = (trust && req.headers.get("x-forwarded-host")) || req.headers.get("host") || url.host;
    try { return new URL(origin).host === host; } catch { return false; }
  };

  const sessionOf = (req: Request): string => { const c = readCookie(req, COOKIE); return c ? sha256(c) : ""; };
  const authorised = (req: Request): boolean => {
    if (insecure) return true;
    const h = req.headers.get("authorization") ?? "";
    if (o.token && h.startsWith("Bearer ") && safeEqual(h.slice(7), o.token)) return true;
    const sh = sessionOf(req);
    return !!sh && store.checkSession(sh, Date.now() + SESSION_MS);
  };
  const startSession = (req: Request, url: URL): Response => {
    const t = newSessionToken();
    store.addSession(sha256(t), Date.now() + SESSION_MS);
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(t, SESSION_MS, isHttps(req, url)) });
  };

  async function authRoutes(req: Request, url: URL, ip: string): Promise<Response | null> {
    const p = url.pathname, m = req.method;
    if (p === "/api/auth/status" && m === "GET") {
      return json({ passwordSet: !!store.getPasswordHash(), authed: authorised(req), insecure, version: VERSION });
    }
    if (p === "/api/auth/setup" && m === "POST") {
      if (store.getPasswordHash()) return json({ error: "a password is already set" }, 409);
      if (limiter.blocked(ip)) return json({ error: "too many attempts, wait five minutes" }, 429);
      const body = (await req.json().catch(() => null)) as { password?: unknown } | null;
      const bad = passwordProblem(body?.password);
      if (bad) return json({ error: bad }, 400);
      store.setPasswordHash(await hashPassword(body!.password as string));
      return startSession(req, url);
    }
    if (p === "/api/auth/login" && m === "POST") {
      if (limiter.blocked(ip)) return json({ error: "too many failed attempts, wait five minutes" }, 429);
      const body = (await req.json().catch(() => null)) as { password?: unknown } | null;
      const hash = store.getPasswordHash();
      const ok = !!hash && typeof body?.password === "string" && body.password.length <= 200 && (await verifyPassword(body.password, hash));
      if (!ok) { limiter.fail(ip); return json({ error: "wrong password" }, 401); }
      limiter.ok(ip);
      return startSession(req, url);
    }
    if (p === "/api/auth/logout" && m === "POST") {
      const sh = sessionOf(req); if (sh) store.deleteSession(sh);
      return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", 0, isHttps(req, url)) });
    }
    if (p === "/api/auth/password" && m === "POST") {
      if (!authorised(req)) return json({ error: "unauthorised" }, 401);
      if (limiter.blocked(ip)) return json({ error: "too many failed attempts, wait five minutes" }, 429);
      const body = (await req.json().catch(() => null)) as { current?: unknown; password?: unknown } | null;
      const hash = store.getPasswordHash();
      if (hash && !(typeof body?.current === "string" && (await verifyPassword(body.current, hash)))) { limiter.fail(ip); return json({ error: "current password is wrong" }, 403); }
      const bad = passwordProblem(body?.password);
      if (bad) return json({ error: bad }, 400);
      store.setPasswordHash(await hashPassword(body!.password as string));
      return startSession(req, url);
    }
    return null;
  }

  async function api(req: Request, url: URL): Promise<Response> {
    const p = url.pathname, m = req.method;
    if (p === "/api/state" && m === "GET") {
      const checkins = store.listCheckins();
      const doneCount = checkins.filter((c) => c.done).length;
      return json({
        plan: store.getPlan(), checkins, version: VERSION,
        tip: { due: tipDue(tipEnabled, doneCount, store.getMeta<TipState>("tip")), url: KOFI_URL },
      });
    }
    if (p === "/api/tip" && m === "POST") {
      const body = (await req.json().catch(() => null)) as { action?: unknown } | null;
      const next = tipNext(String(body?.action ?? ""));
      if (!next) return json({ error: "action must be later, thanks or never" }, 400);
      store.setMeta("tip", next);
      return json({ ok: true });
    }
    if (p === "/api/plan" && m === "PUT") {
      const body = await req.json().catch(() => null);
      const v = validatePlan(body);
      if (typeof v === "string") return json({ error: v }, 400);
      // a bucket or debt that a saved check-in refers to may be archived but not deleted, or its history would lose its name
      const used = store.referencedIds();
      const missingB = [...used.buckets].filter((id) => !v.buckets.some((b) => b.id === id));
      const missingD = [...used.debts].filter((id) => !v.debts.some((d) => d.id === id));
      if (missingB.length || missingD.length) return json({ error: `cannot delete ${[...missingB, ...missingD].join(", ")}: saved check-ins use it. Archive it instead.` }, 409);
      store.putPlan(v);
      return json({ ok: true });
    }
    const ck = p.match(/^\/api\/checkins\/([^/]+)$/);
    if (ck) {
      const month = decodeURIComponent(ck[1]!);
      if (!isMonthKey(month)) return json({ error: "bad month" }, 400);
      if (m === "PUT") {
        const body = await req.json().catch(() => null);
        const v = validateCheckin(body);
        if (typeof v === "string") return json({ error: v }, 400);
        if (v.month !== month) return json({ error: "month in the body does not match the URL" }, 400);
        store.putCheckin(v);
        return json({ ok: true });
      }
      if (m === "DELETE") return store.deleteCheckin(month) ? json({ ok: true }) : json({ error: "not found" }, 404);
    }
    if (p === "/api/export.json" && m === "GET") {
      return new Response(JSON.stringify({ version: 2, exportedAt: new Date().toISOString(), plan: store.getPlan(), checkins: store.listCheckins() }, null, 2),
        { headers: { "Content-Type": "application/json", "Content-Disposition": 'attachment; filename="downspout-backup.json"', ...SECURITY_HEADERS } });
    }
    if (p === "/api/export.csv" && m === "GET") {
      return new Response(exportCsv(store.listCheckins(), store.getPlan()), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="downspout-history.csv"', ...SECURITY_HEADERS } });
    }
    if (p === "/api/import" && m === "POST") {
      const body = (await req.json().catch(() => null)) as { version?: unknown; plan?: unknown; checkins?: unknown } | null;
      if (!body || body.version !== 2 || !Array.isArray(body.checkins) || body.checkins.length > 1200) return json({ error: "body must be a version 2 backup: { version: 2, plan, checkins: [...] }" }, 400);
      const plan = validatePlan(body.plan);
      if (typeof plan === "string") return json({ error: plan }, 400);
      const clean: Checkin[] = [];
      for (const c of body.checkins) { const v = validateCheckin(c); if (typeof v === "string") return json({ error: v }, 400); clean.push(v); }
      store.replaceAll(plan, clean);
      return json({ ok: true, checkins: clean.length });
    }
    return json({ error: "not found" }, 404);
  }

  function serveStatic(pathname: string): Response {
    const rel = pathname === "/" ? "/index.html" : pathname;
    const full = normalize(join(dist, rel));
    if (full !== dist && !full.startsWith(dist + sep)) return new Response("Not found", { status: 404 });
    if (!existsSync(full) || !statSync(full).isFile()) return new Response("Not found", { status: 404, headers: SECURITY_HEADERS });
    const ext = full.slice(full.lastIndexOf("."));
    return new Response(Bun.file(full), { headers: { "Content-Type": MIME[ext] ?? "application/octet-stream", ...SECURITY_HEADERS } });
  }

  const server = Bun.serve({
    port: o.port,
    hostname: o.hostname ?? "0.0.0.0",
    maxRequestBodySize: 512 * 1024,
    async fetch(req, srv) {
      await ready;
      const url = new URL(req.url);
      if (url.pathname === "/healthz") return json({ ok: true, version: VERSION });
      if (url.pathname.startsWith("/api/")) {
        if (req.method !== "GET" && req.method !== "HEAD" && !sameOrigin(req, url)) return json({ error: "cross-site request refused" }, 403);
        const ip = clientIp(req, srv);
        try {
          const a = await authRoutes(req, url, ip);
          if (a) return a;
          if (!authorised(req)) {
            if (req.headers.get("authorization")) { if (limiter.blocked(ip)) return json({ error: "too many failed attempts, wait five minutes" }, 429); limiter.fail(ip); }
            return json({ error: "unauthorised" }, 401);
          }
          return await api(req, url);
        } catch (e) { console.error("api error", e); return json({ error: "server error" }, 500); }
      }
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
      return serveStatic(url.pathname);
    },
  });
  return { server, store, stop: () => { server.stop(true); store.close(); } };
}

if (import.meta.main) {
  const env = process.env;
  const insecure = env.DOWNSPOUT_INSECURE === "1";
  const { server } = createServer({
    port: Number(env.PORT ?? 8210),
    dataDir: env.DATA_DIR ?? "./data",
    distDir: env.DIST_DIR ?? join(import.meta.dir, "../../dist"),
    token: env.DOWNSPOUT_TOKEN || null,
    password: env.DOWNSPOUT_PASSWORD || null,
    insecure,
    trustProxy: env.DOWNSPOUT_TRUST_PROXY === "1",
    tip: env.DOWNSPOUT_TIP !== "off",
  });
  console.log(`downspout ${VERSION} listening on :${server.port} (${insecure ? "NO AUTH, dev only" : "password login"})`);
}

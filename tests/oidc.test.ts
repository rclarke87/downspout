import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/server/index.ts";
import { isAllowed, oidcFromEnv } from "../src/server/oidc.ts";
import { CLIENT, startMockOidc } from "./mock-oidc.ts";

let dir: string, idp: Awaited<ReturnType<typeof startMockOidc>>, n = 0;
const log = spyOn(console, "error").mockImplementation(() => {});
beforeAll(async () => { dir = mkdtempSync(join(tmpdir(), "ds-oidc-")); idp = await startMockOidc(); });
afterAll(() => { idp.stop(); rmSync(dir, { recursive: true, force: true }); log.mockRestore(); });
beforeEach(() => { idp.opts.claims = {}; idp.opts.tamper = null; idp.opts.discovery = {}; idp.opts.down = false; log.mockClear(); });

async function app(users = ["sam"], extra: { dataDir?: string; password?: string; username?: string } = {}) {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }), port = probe.port!;
  await probe.stop(true);
  const base = `http://127.0.0.1:${port}`;
  const s = createServer({ port, hostname: "127.0.0.1", dataDir: join(dir, `d${n++}`), distDir: dir, ...extra, oidc: { issuer: idp.issuer, clientId: CLIENT.id, clientSecret: CLIENT.secret, publicUrl: base, users, name: "Authentik" } });
  return { base, stop: s.stop };
}
const cookies = (r: Response) => r.headers.getSetCookie().map((c) => c.split(";")[0]!);
const session = (r: Response) => cookies(r).find((c) => /^ds_session=./.test(c)) ?? null;
const visit = (url: string, cookie = "") => fetch(url, { redirect: "manual", headers: { Cookie: cookie } });

/** Start at Downspout, pass through the provider, and stop just before the callback. */
async function toCallback(base: string) {
  const start = await visit(`${base}/api/auth/oidc/login`);
  const back = await visit(start.headers.get("location")!);
  return { start, flow: cookies(start)[0] ?? "", callback: back.headers.get("location")! };
}
async function signIn(base: string) { const f = await toCallback(base); return visit(f.callback, f.flow); }
const lastLog = () => String(log.mock.calls.at(-1)?.[0] ?? "");
async function refused(base: string, code: string, reason: string) {
  const r = await signIn(base);
  expect(r.headers.get("location")).toBe(`/?signin=${code}`);
  expect(session(r)).toBeNull();
  expect(lastLog()).toContain(reason);
}

describe("single sign-on", () => {
  test("signs an allowed person in with PKCE, state and nonce", async () => {
    const a = await app(), f = await toCallback(a.base), q = idp.seen.authorize!;
    expect(q.get("code_challenge_method")).toBe("S256");
    for (const k of ["state", "nonce", "code_challenge"]) expect(q.get(k)!.length).toBeGreaterThan(40);
    expect(q.get("scope")).toBe("openid profile"); // this provider offers no email scope
    expect(f.start.headers.getSetCookie()[0]).toMatch(/HttpOnly; SameSite=Lax/);
    const r = await visit(f.callback, f.flow);
    expect(r.headers.get("location")).toBe("/");
    expect(r.headers.getSetCookie().find((c) => c.startsWith("ds_session="))).toMatch(/HttpOnly; SameSite=Strict/);
    expect((await visit(`${a.base}/api/state`, session(r)!)).status).toBe(200);
    expect(((await (await fetch(`${a.base}/api/auth/status`)).json()) as any).sso).toEqual({ name: "Authentik", url: `${a.base}/api/auth/oidc/login` });
    const again = await visit(f.callback, f.flow); // the same answer cannot be used twice
    expect(session(again)).toBeNull();
    a.stop();
  });

  test("turns away people who are not on the list", async () => {
    const a = await app(["sam"]);
    idp.opts.claims = { preferred_username: "eve" };
    await refused(a.base, "not_allowed", '"eve"');
    a.stop();
  });

  test("needs the state and cookie from this browser, and strangers cannot use up the attempts", async () => {
    const a = await app(), f = await toCallback(a.base);
    const wrong = new URL(f.callback); wrong.searchParams.set("state", "x");
    for (const [url, cookie] of [[wrong.href, f.flow], [f.callback, ""], [`${a.base}/api/auth/oidc/callback`, f.flow]] as const) {
      const r = await visit(url, cookie);
      expect(r.headers.get("location")).toBe("/?signin=expired");
      expect(r.headers.getSetCookie()).toEqual([]);
    }
    for (let i = 0; i < 25; i++) await visit(`${a.base}/api/auth/oidc/callback?state=x&code=x`);
    expect(session(await visit(f.callback, f.flow))).not.toBeNull();
    a.stop();
  });

  test("a refusal at the provider is passed on", async () => {
    const a = await app(), f = await toCallback(a.base), u = new URL(f.callback);
    u.searchParams.delete("code"); u.searchParams.set("error", "access_denied");
    const r = await visit(u.href, f.flow);
    expect(r.headers.get("location")).toBe("/?signin=denied");
    expect(session(r)).toBeNull();
    a.stop();
  });

  const now = () => Math.floor(Date.now() / 1000);
  const claimCases: [string, () => Record<string, unknown>, string][] = [
    ["another issuer", () => ({ iss: "https://evil.example.com/" }), "another issuer"],
    ["another app", () => ({ aud: "other" }), "another app"],
    ["several apps without azp", () => ({ aud: [CLIENT.id, "other"] }), "issued to another app"],
    ["another azp", () => ({ azp: "other" }), "issued to another app"],
    ["an expired token", () => ({ exp: now() - 120 }), "expired"],
    ["no expiry", () => ({ exp: undefined }), "expired"],
    ["a token from the future", () => ({ iat: now() + 600 }), "future"],
    ["another sign-in's nonce", () => ({ nonce: "x" }), "another sign-in"],
    ["no nonce", () => ({ nonce: undefined }), "another sign-in"],
    ["no subject", () => ({ sub: undefined }), "names nobody"],
  ];
  test.each(claimCases)("refuses %s", async (_name, claims, reason) => {
    const a = await app(["*"]);
    idp.opts.claims = claims();
    await refused(a.base, "failed", reason);
    a.stop();
  });

  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const hs256 = (token: string, key: string) => { const b = `${part({ alg: "HS256" })}.${token.split(".")[1]}`; return `${b}.${createHmac("sha256", key).update(b).digest("base64url")}`; };
  const claimsOf = (t: string) => JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
  const signatureCases: [string, (t: string) => string | Promise<string>, string][] = [
    ["changed contents", (t) => { const [h, , s] = t.split("."); return `${h}.${part({ ...claimsOf(t), sub: "admin" })}.${s}`; }, "signature is wrong"],
    ["alg none", (t) => `${part({ alg: "none" })}.${t.split(".")[1]}.`, "not accepted"],
    ["HS256 when the provider does not use it", (t) => hs256(t, CLIENT.secret), "not accepted"],
    ["an unknown key", (t) => idp.sign(claimsOf(t), { alg: "RS256", kid: "k2" }), "no key matching"],
    ["RS256 relabelled ES256", (t) => idp.sign(claimsOf(t), { alg: "ES256", kid: "k1" }), "no key matching"],
    ["a malformed token", () => "nonsense", "malformed"],
  ];
  test.each(signatureCases)("refuses %s", async (_name, tamper, reason) => {
    const a = await app(["*"]);
    idp.opts.tamper = tamper;
    await refused(a.base, "failed", reason);
    a.stop();
  });

  test("accepts HS256 only with the client secret, when the provider uses it", async () => {
    idp.opts.discovery = { id_token_signing_alg_values_supported: ["HS256"] };
    const a = await app();
    idp.opts.tamper = (t) => hs256(t, "guess");
    await refused(a.base, "failed", "signature is wrong");
    idp.opts.tamper = (t) => hs256(t, CLIENT.secret);
    expect(session(await signIn(a.base))).not.toBeNull();
    a.stop();
  });

  test("accepts ES256, and basic client authentication", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "e1" };
    const keys = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ keys: [jwk] }) });
    idp.opts.discovery = { jwks_uri: `http://127.0.0.1:${keys.port}/`, token_endpoint_auth_methods_supported: ["client_secret_basic"] };
    idp.opts.tamper = async (t) => {
      const b = `${part({ alg: "ES256", kid: "e1" })}.${t.split(".")[1]}`;
      return `${b}.${Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(b))).toString("base64url")}`;
    };
    const a = await app();
    expect(session(await signIn(a.base))).not.toBeNull();
    expect(idp.seen.token!.has("client_secret")).toBe(false);
    a.stop(); keys.stop(true);
  });

  test("a provider that is down or calls itself something else leaves the password working", async () => {
    for (const [set, reason] of [[() => { idp.opts.down = true; }, "503"], [() => { idp.opts.down = false; idp.opts.discovery = { issuer: "https://evil.example.com/" }; }, "calls itself"]] as const) {
      set();
      const a = await app(["sam"], { username: "sam", password: "a good long password" });
      const r = await visit(`${a.base}/api/auth/oidc/login`);
      expect(r.headers.get("location")).toBe("/?signin=unavailable");
      expect(lastLog()).toContain(reason);
      const login = await fetch(`${a.base}/api/auth/login`, { method: "POST", body: JSON.stringify({ username: "sam", password: "a good long password" }) });
      expect(login.status).toBe(200);
      a.stop();
    }
  });

  test("a stranger cannot claim the password; a signed-in person can add one", async () => {
    const a = await app();
    const post = (path: string, body: unknown, cookie = "") => fetch(a.base + path, { method: "POST", headers: { Cookie: cookie }, body: JSON.stringify(body) });
    const creds = { username: "sam", password: "a second way in" };
    expect((await post("/api/auth/setup", creds)).status).toBe(403);
    expect((await post("/api/auth/password", creds)).status).toBe(401);
    const cookie = session(await signIn(a.base))!;
    expect((await post("/api/auth/password", { password: creds.password }, cookie)).status).toBe(400); // the first password needs a username
    expect((await post("/api/auth/password", creds, cookie)).status).toBe(200);
    expect((await post("/api/auth/login", creds)).status).toBe(200);
    a.stop();
  });

  test("changing who may sign in ends old sessions, a plain restart does not", async () => {
    const dataDir = join(dir, "restart");
    const status = async (users: string[], cookie: string) => { const a = await app(users, { dataDir }); const r = await visit(`${a.base}/api/state`, cookie); a.stop(); return r.status; };
    const a = await app(["sam", "eve"], { dataDir }), cookie = session(await signIn(a.base))!;
    a.stop();
    expect(await status(["eve", "sam"], cookie)).toBe(200);
    expect(await status(["eve"], cookie)).toBe(401);
  });
});

describe("single sign-on settings", () => {
  test("each entry matches one kind of claim", () => {
    const c = { sub: "Abc", preferred_username: "Sam", email: "sam@example.com", email_verified: true };
    for (const ok of ["*", "sam", "sub:Abc", "email:SAM@example.com"]) expect(isAllowed([ok], c)).toBe(true);
    for (const no of ["sub:abc", "Abc", "sam@example.com", "email:sam", "sub:Sam", ""]) expect(isAllowed([no], c)).toBe(false);
    for (const v of [false, undefined, "true"]) expect(isAllowed(["email:sam@example.com"], { ...c, email_verified: v })).toBe(false);
    expect(isAllowed(["email:sam@example.com", "sub:Abc"], { sub: "x", preferred_username: "sam@example.com" })).toBe(false);
    expect(isAllowed(["sam"], { sub: "x" })).toBe(false);
  });
  const env = { DOWNSPOUT_URL: "https://money.example.com/", DOWNSPOUT_OIDC_ISSUER: "https://auth.example.com/application/o/downspout/", DOWNSPOUT_OIDC_CLIENT_ID: "id", DOWNSPOUT_OIDC_CLIENT_SECRET: "secret", DOWNSPOUT_OIDC_USERS: "sam, sub: abc ,email:x@example.com," };
  test("are off when unset, and read when complete", () => {
    expect(oidcFromEnv({})).toBeNull();
    expect(oidcFromEnv({ DOWNSPOUT_URL: "https://money.example.com" })).toBeNull();
    expect(oidcFromEnv(env)).toMatchObject({ publicUrl: "https://money.example.com", users: ["sam", "sub:abc", "email:x@example.com"], name: "Authentik" });
  });
  test("stop the start when incomplete or unsafe", () => {
    expect(() => oidcFromEnv({ ...env, DOWNSPOUT_OIDC_USERS: "" })).toThrow("DOWNSPOUT_OIDC_USERS");
    expect(() => oidcFromEnv({ ...env, DOWNSPOUT_URL: undefined })).toThrow("missing: DOWNSPOUT_URL");
    expect(() => oidcFromEnv({ ...env, DOWNSPOUT_OIDC_USERS: " , " })).toThrow("nobody");
    expect(() => oidcFromEnv({ ...env, DOWNSPOUT_OIDC_ISSUER: "http://auth.example.com/" })).toThrow("https");
    expect(() => oidcFromEnv({ ...env, DOWNSPOUT_URL: "https://example.com/money" })).toThrow("address only");
  });
});

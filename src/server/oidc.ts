import { newSessionToken, safeEqual } from "./auth.ts";

/**
 * Optional single sign-on through an OpenID Connect provider such as Authentik. Authorisation code flow with PKCE.
 * This is the only code in Downspout that makes outbound requests, and only to the configured provider.
 */
export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Where browsers reach Downspout, origin only: https://money.example.com */
  publicUrl: string;
  /** Who may sign in: usernames, "email:..." or "sub:..." entries, or "*" for anyone the provider lets through. */
  users: string[];
  /** Shown on the button. */
  name: string;
}

export const OIDC_START = "/api/auth/oidc/login";
export const OIDC_CALLBACK = "/api/auth/oidc/callback";
export const OIDC_FLOW_MS = 10 * 60_000;
const TIMEOUT_MS = 10_000;
const DISCOVERY_MS = 3_600_000;
const SKEW_S = 60;

/** A sign-in that ended for a reason the user should see. `detail` is for the server log only. */
export class OidcError extends Error {
  constructor(readonly code: "expired" | "denied" | "not_allowed" | "failed", detail: string) { super(detail); }
}

/** HTTPS only, except on this machine (local testing). */
function checkedUrl(raw: unknown, what: string): URL {
  let u: URL;
  try { u = new URL(String(raw)); } catch { throw new Error(`${what} is not a valid URL`); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new Error(`${what} must start with https://`);
  return u;
}

/** Reads the settings. Null when single sign-on is not configured; throws when it is only half configured. */
export function oidcFromEnv(env: Record<string, string | undefined>): OidcConfig | null {
  const get = (k: string): string => (env[k] ?? "").trim();
  const required = ["DOWNSPOUT_OIDC_ISSUER", "DOWNSPOUT_OIDC_CLIENT_ID", "DOWNSPOUT_OIDC_CLIENT_SECRET", "DOWNSPOUT_OIDC_USERS"];
  if (!required.some(get)) return null;
  const missing = [...required, "DOWNSPOUT_URL"].filter((k) => !get(k));
  if (missing.length) throw new Error(`single sign-on is only partly set up, missing: ${missing.join(", ")}`);
  checkedUrl(get("DOWNSPOUT_OIDC_ISSUER"), "DOWNSPOUT_OIDC_ISSUER");
  const pub = checkedUrl(get("DOWNSPOUT_URL"), "DOWNSPOUT_URL");
  if (pub.pathname !== "/" || pub.search || pub.hash) throw new Error("DOWNSPOUT_URL must be the address only, such as https://money.example.com");
  const users = get("DOWNSPOUT_OIDC_USERS").split(",").map((s) => s.trim().replace(/^(sub|email):\s+/, "$1:")).filter(Boolean);
  if (!users.length) throw new Error("DOWNSPOUT_OIDC_USERS names nobody");
  return {
    issuer: get("DOWNSPOUT_OIDC_ISSUER"), clientId: get("DOWNSPOUT_OIDC_CLIENT_ID"), clientSecret: get("DOWNSPOUT_OIDC_CLIENT_SECRET"),
    publicUrl: pub.origin, users, name: get("DOWNSPOUT_OIDC_NAME") || "Authentik",
  };
}

type Claims = Record<string, unknown>;
interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; [k: string]: unknown }
type Jwk = JsonWebKey & { kid?: string; use?: string };

/** Each entry names one kind of claim, so a username that looks like an email address cannot match an email entry. */
export function isAllowed(users: string[], c: Claims): boolean {
  const same = (a: string, b: unknown): boolean => typeof b === "string" && b !== "" && a.toLowerCase() === b.toLowerCase();
  return users.some((u) => {
    if (u === "*") return true;
    if (u.startsWith("sub:")) return u.slice(4) === c.sub;
    if (u.startsWith("email:")) return c.email_verified === true && same(u.slice(6), c.email);
    return same(u, c.preferred_username);
  });
}

const b64 = (s: string): Uint8Array<ArrayBuffer> => new Uint8Array(Buffer.from(s, "base64url"));
const decodePart = (s: string): Claims => {
  const v: unknown = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
  return v as Claims;
};
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

async function s256(v: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v))).toString("base64url");
}

export class OidcClient {
  private cached: { at: number; d: Discovery } | null = null;
  constructor(readonly cfg: OidcConfig) {}

  get startUrl(): string { return this.cfg.publicUrl + OIDC_START; }
  get secure(): boolean { return this.cfg.publicUrl.startsWith("https:"); }
  /** Holds state, nonce and PKCE verifier between the two redirects. `__Host-` stops sibling subdomains planting one. */
  get cookieName(): string { return this.secure ? "__Host-ds_oidc" : "ds_oidc"; }
  /** Lax, not Strict: it has to come back on the redirect from the provider. */
  flowCookie(value: string): string {
    return `${this.cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${value ? OIDC_FLOW_MS / 1000 : 0}${this.secure ? "; Secure" : ""}`;
  }

  private async getJson(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    // never follow redirects: the token request carries the client secret
    const r = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = (await r.json().catch(() => null)) as Record<string, unknown> | null;
    if (!r.ok) throw new Error(`${new URL(url).pathname} answered ${r.status}${typeof body?.error === "string" ? ` (${body.error})` : ""}`);
    if (!body || typeof body !== "object") throw new Error(`${new URL(url).pathname} did not return JSON`);
    return body;
  }

  private async discover(): Promise<Discovery> {
    if (this.cached && Date.now() - this.cached.at < DISCOVERY_MS) return this.cached.d;
    const bare = (s: string): string => s.replace(/\/+$/, "");
    const d = (await this.getJson(bare(this.cfg.issuer) + "/.well-known/openid-configuration")) as Discovery;
    if (typeof d.issuer !== "string" || bare(d.issuer) !== bare(this.cfg.issuer)) throw new Error(`the provider calls itself ${JSON.stringify(d.issuer)}, not DOWNSPOUT_OIDC_ISSUER`);
    for (const k of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) checkedUrl(d[k], k);
    this.cached = { at: Date.now(), d };
    return d;
  }

  /** Where to send the browser, and the cookie to set on the way. */
  async begin(): Promise<{ location: string; cookie: string }> {
    const d = await this.discover();
    const state = newSessionToken(), nonce = newSessionToken(), verifier = newSessionToken();
    const offered = list(d.scopes_supported);
    const scope = ["openid", "profile", "email"].filter((s) => s === "openid" || !offered.length || offered.includes(s)).join(" ");
    const u = new URL(d.authorization_endpoint);
    const q = { response_type: "code", client_id: this.cfg.clientId, redirect_uri: this.cfg.publicUrl + OIDC_CALLBACK, scope, state, nonce, code_challenge: await s256(verifier), code_challenge_method: "S256" };
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    return { location: u.href, cookie: this.flowCookie([state, nonce, verifier].join(".")) };
  }

  /** Checks the provider's answer and that this person may sign in. Throws OidcError otherwise. */
  async finish(query: URLSearchParams, flow: string): Promise<void> {
    const [state, nonce, verifier] = flow.split(".");
    if (!state || !nonce || !verifier || !safeEqual(query.get("state") ?? "", state)) throw new OidcError("expired", "no matching sign-in was started in this browser");
    if (query.get("error")) throw new OidcError("denied", `the provider refused: ${JSON.stringify(query.get("error"))}`);
    const code = query.get("code");
    if (!code) throw new OidcError("failed", "the provider sent no code");
    let claims: Claims;
    try {
      const d = await this.discover();
      claims = await this.verify(await this.redeem(d, code, verifier), d, nonce);
    } catch (e) { throw new OidcError("failed", e instanceof Error ? e.message : String(e)); }
    if (!isAllowed(this.cfg.users, claims)) {
      const unverified = claims.email && claims.email_verified !== true ? " (the provider has not verified their email, so email: entries do not count)" : "";
      throw new OidcError("not_allowed", `username ${JSON.stringify(claims.preferred_username ?? null)}, sub ${JSON.stringify(claims.sub)} is not in DOWNSPOUT_OIDC_USERS${unverified}`);
    }
  }

  private async redeem(d: Discovery, code: string, verifier: string): Promise<string> {
    const { clientId, clientSecret, publicUrl } = this.cfg;
    const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: publicUrl + OIDC_CALLBACK, code_verifier: verifier });
    const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
    if (list(d.token_endpoint_auth_methods_supported).includes("client_secret_post")) { form.set("client_id", clientId); form.set("client_secret", clientSecret); }
    else headers.Authorization = "Basic " + Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64");
    const t = await this.getJson(d.token_endpoint, { method: "POST", headers, body: form.toString() });
    if (typeof t.id_token !== "string") throw new Error("the provider returned no id_token");
    return t.id_token;
  }

  private async verify(token: string, d: Discovery, nonce: string): Promise<Claims> {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("the id_token is malformed");
    const [h, p, s] = parts as [string, string, string];
    const header = decodePart(h), data = new TextEncoder().encode(`${h}.${p}`), sig = b64(s);
    if (!(await this.signatureOk(header, d, data, sig))) throw new Error("the id_token signature is wrong");
    const c = decodePart(p), now = Date.now() / 1000;
    const aud = typeof c.aud === "string" ? [c.aud] : list(c.aud);
    if (c.iss !== d.issuer) throw new Error("the id_token is from another issuer");
    if (!aud.includes(this.cfg.clientId)) throw new Error("the id_token is for another app");
    if ((aud.length > 1 || c.azp !== undefined) && c.azp !== this.cfg.clientId) throw new Error("the id_token was issued to another app");
    if (typeof c.exp !== "number" || c.exp < now - SKEW_S) throw new Error("the id_token has expired");
    if (typeof c.nbf === "number" && c.nbf > now + SKEW_S) throw new Error("the id_token is not valid yet (check the server clock)");
    if (typeof c.iat !== "number" || c.iat > now + SKEW_S) throw new Error("the id_token is from the future (check the server clock)");
    if (typeof c.nonce !== "string" || !safeEqual(c.nonce, nonce)) throw new Error("the id_token belongs to another sign-in");
    if (typeof c.sub !== "string" || !c.sub) throw new Error("the id_token names nobody");
    return c;
  }

  /** Each algorithm is tied to its own kind of key, so a token cannot choose how it is checked. */
  private async signatureOk(header: Claims, d: Discovery, data: Uint8Array<ArrayBuffer>, sig: Uint8Array<ArrayBuffer>): Promise<boolean> {
    if (header.alg === "HS256" && list(d.id_token_signing_alg_values_supported).includes("HS256")) {
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(this.cfg.clientSecret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
      return crypto.subtle.verify("HMAC", key, sig, data);
    }
    if (header.alg !== "RS256" && header.alg !== "ES256") throw new Error(`the id_token uses ${JSON.stringify(header.alg)}, which is not accepted`);
    const rsa = header.alg === "RS256";
    const keys = ((await this.getJson(d.jwks_uri)).keys ?? []) as Jwk[];
    const fits = (Array.isArray(keys) ? keys : []).filter((k) => k.kty === (rsa ? "RSA" : "EC") && (rsa || k.crv === "P-256") && (!k.use || k.use === "sig"));
    const jwk = header.kid === undefined ? (fits.length === 1 ? fits[0] : undefined) : fits.find((k) => k.kid === header.kid);
    if (!jwk) throw new Error("the provider has no key matching the id_token");
    if (rsa) {
      const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
      return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, data);
    }
    const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, data);
  }
}

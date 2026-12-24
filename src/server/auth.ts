import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const COOKIE = "ds_session";
export const SESSION_MS = 30 * 86_400_000;
export const MIN_PASSWORD = 10;
export const MAX_PASSWORD = 200;

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
export const newSessionToken = (): string => randomBytes(32).toString("base64url");

export function safeEqual(a: string, b: string): boolean {
  const x = createHash("sha256").update(a).digest(), y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
}

export function passwordProblem(p: unknown): string | null {
  if (typeof p !== "string") return "password must be text";
  if (p.length < MIN_PASSWORD) return `password must be at least ${MIN_PASSWORD} characters`;
  if (p.length > MAX_PASSWORD) return `password must be at most ${MAX_PASSWORD} characters`;
  return null;
}

export const MAX_USERNAME = 64;
export function usernameProblem(u: unknown): string | null {
  if (typeof u !== "string" || !u.trim()) return "choose a username";
  if (u.trim().length > MAX_USERNAME) return `username must be at most ${MAX_USERNAME} characters`;
  if (/[\u0000-\u001f\u007f]/.test(u)) return "username has characters that cannot be used";
  return null;
}
/** Usernames ignore case and surrounding spaces. */
export const sameUsername = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

export const hashPassword = (p: string): Promise<string> => Bun.password.hash(p, { algorithm: "argon2id" });
export const verifyPassword = (p: string, hash: string): Promise<boolean> => Bun.password.verify(p, hash).catch(() => false);

export function readCookie(req: Request, name: string): string {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}

export function sessionCookie(value: string, maxAgeMs: number, secure: boolean): string {
  return `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? "; Secure" : ""}`;
}

/** Simple per-key failure counter: `limit` failures inside `windowMs` block further attempts until the window passes. */
export class FailureLimiter {
  private m = new Map<string, { n: number; t: number }>();
  constructor(private limit = 10, private windowMs = 300_000) {}
  blocked(key: string): boolean {
    const f = this.m.get(key);
    return !!f && Date.now() - f.t < this.windowMs && f.n >= this.limit;
  }
  fail(key: string): void {
    const f = this.m.get(key);
    this.m.set(key, { n: f && Date.now() - f.t < this.windowMs ? f.n + 1 : 1, t: Date.now() });
    if (this.m.size > 5000) this.m.clear();
  }
  ok(key: string): void { this.m.delete(key); }
}

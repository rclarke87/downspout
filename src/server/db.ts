import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Bucket, Checkin, Debt, OneOff, Plan } from "../shared/model.ts";

/**
 * SQLite store. The plan (income and bills, buckets, debts, one-offs) lives in its own tables so buckets can be
 * added, changed and removed; check-ins are JSON documents keyed by month. The server validates before it writes.
 */
export class Store {
  private db: Database;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS checkins (month TEXT PRIMARY KEY, json TEXT NOT NULL, saved_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS plan_config (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS plan_buckets (id TEXT PRIMARY KEY, position INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS plan_debts (id TEXT PRIMARY KEY, position INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS plan_events (id TEXT PRIMARY KEY, month TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS auth (id INTEGER PRIMARY KEY CHECK (id = 1), hash TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, json TEXT NOT NULL);
    `);
    // added after 0.1.2; stays empty on older installs until a username is chosen
    const cols = this.db.query("PRAGMA table_info(auth)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "username")) this.db.exec("ALTER TABLE auth ADD COLUMN username TEXT;");
  }

  getPlan(): Plan | null {
    const c = this.db.query("SELECT json FROM plan_config WHERE id = 1").get() as { json: string } | null;
    if (!c) return null;
    const all = <T>(sql: string) => (this.db.query(sql).all() as { json: string }[]).map((r) => JSON.parse(r.json) as T);
    return {
      config: JSON.parse(c.json) as Plan["config"],
      buckets: all<Bucket>("SELECT json FROM plan_buckets ORDER BY position ASC"),
      debts: all<Debt>("SELECT json FROM plan_debts ORDER BY position ASC"),
      events: all<OneOff>("SELECT json FROM plan_events ORDER BY month ASC, id ASC"),
    };
  }

  private writePlan(p: Plan): void {
    this.db.exec("DELETE FROM plan_buckets; DELETE FROM plan_debts; DELETE FROM plan_events; DELETE FROM plan_config;");
    this.db.query("INSERT INTO plan_config (id, json, updated_at) VALUES (1, ?1, ?2)").run(JSON.stringify(p.config), new Date().toISOString());
    const ib = this.db.query("INSERT INTO plan_buckets (id, position, json) VALUES (?1, ?2, ?3)");
    p.buckets.forEach((b, i) => ib.run(b.id, i, JSON.stringify(b)));
    const id = this.db.query("INSERT INTO plan_debts (id, position, json) VALUES (?1, ?2, ?3)");
    p.debts.forEach((d, i) => id.run(d.id, i, JSON.stringify(d)));
    const ie = this.db.query("INSERT INTO plan_events (id, month, json) VALUES (?1, ?2, ?3)");
    p.events.forEach((e) => ie.run(e.id, e.month, JSON.stringify(e)));
  }
  /** Replace the whole plan atomically. */
  putPlan(p: Plan): void { this.db.transaction(() => this.writePlan(p))(); }

  listCheckins(): Checkin[] {
    return (this.db.query("SELECT json FROM checkins ORDER BY month ASC").all() as { json: string }[])
      .map((r) => JSON.parse(r.json) as Checkin);
  }
  putCheckin(c: Checkin): void {
    this.db.query("INSERT INTO checkins (month, json, saved_at) VALUES (?1, ?2, ?3) ON CONFLICT(month) DO UPDATE SET json = ?2, saved_at = ?3")
      .run(c.month, JSON.stringify(c), c.savedAt);
  }
  deleteCheckin(month: string): boolean {
    return this.db.query("DELETE FROM checkins WHERE month = ?1").run(month).changes > 0;
  }
  /** Bucket and debt ids that any check-in refers to (these may be archived but never hard-deleted). */
  referencedIds(): { buckets: Set<string>; debts: Set<string> } {
    const buckets = new Set<string>(), debts = new Set<string>();
    for (const c of this.listCheckins()) {
      Object.keys(c.after.balances).forEach((k) => buckets.add(k));
      Object.keys(c.in.balances).forEach((k) => buckets.add(k));
      Object.keys(c.after.debts).forEach((k) => debts.add(k));
    }
    return { buckets, debts };
  }
  /** Replace the plan and all check-ins in one transaction (restore from a backup). */
  replaceAll(plan: Plan, checkins: Checkin[]): void {
    this.db.transaction(() => {
      this.db.exec("DELETE FROM checkins;");
      this.writePlan(plan);
      for (const c of checkins) this.putCheckin(c);
    })();
  }
  // ---- auth ----
  getPasswordHash(): string | null {
    return (this.db.query("SELECT hash FROM auth WHERE id = 1").get() as { hash: string } | null)?.hash ?? null;
  }
  /** Null on installs from before usernames existed; those sign in with the password alone. */
  getUsername(): string | null {
    return (this.db.query("SELECT username FROM auth WHERE id = 1").get() as { username: string | null } | null)?.username ?? null;
  }
  /** Set (or replace) the password, and the username when one is given. Signs out every session. */
  setCredentials(hash: string, username: string | null = null): void {
    this.db.transaction(() => {
      this.db.query("INSERT INTO auth (id, hash, updated_at, username) VALUES (1, ?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET hash = ?1, updated_at = ?2, username = COALESCE(?3, username)")
        .run(hash, new Date().toISOString(), username?.trim() || null);
      this.clearSessions();
    })();
  }
  clearSessions(): void { this.db.exec("DELETE FROM sessions;"); }
  addSession(tokenHash: string, expiresAt: number): void {
    this.db.query("DELETE FROM sessions WHERE expires_at < ?1").run(Date.now());
    this.db.query("INSERT OR REPLACE INTO sessions (token_hash, expires_at) VALUES (?1, ?2)").run(tokenHash, expiresAt);
  }
  /** True if the session exists and has not expired; extends it (sliding expiry) when `extendTo` is given. */
  checkSession(tokenHash: string, extendTo?: number): boolean {
    const r = this.db.query("SELECT expires_at FROM sessions WHERE token_hash = ?1").get(tokenHash) as { expires_at: number } | null;
    if (!r || r.expires_at < Date.now()) return false;
    if (extendTo && extendTo - r.expires_at > 3_600_000) this.db.query("UPDATE sessions SET expires_at = ?2 WHERE token_hash = ?1").run(tokenHash, extendTo);
    return true;
  }
  deleteSession(tokenHash: string): void { this.db.query("DELETE FROM sessions WHERE token_hash = ?1").run(tokenHash); }

  // ---- small key/value settings (onboarding state, tip-jar state) ----
  getMeta<T>(key: string): T | null {
    const r = this.db.query("SELECT json FROM meta WHERE key = ?1").get(key) as { json: string } | null;
    return r ? (JSON.parse(r.json) as T) : null;
  }
  setMeta(key: string, value: unknown): void {
    this.db.query("INSERT INTO meta (key, json) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET json = ?2").run(key, JSON.stringify(value));
  }

  close(): void { this.db.close(); }
}

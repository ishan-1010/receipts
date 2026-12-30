import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type User = { email: string; businessId: string; businessName: string };
export const SESSION_DAYS = 30;

export function openAccounts(dataDir: string): DatabaseSync {
  mkdirSync(join(dataDir, "businesses"), { recursive: true });
  const db = new DatabaseSync(join(dataDir, "accounts.db"));
  db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (email TEXT PRIMARY KEY, hash TEXT NOT NULL, businessId TEXT UNIQUE NOT NULL, businessName TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (tokenHash TEXT PRIMARY KEY, email TEXT NOT NULL, expiresAt INTEGER NOT NULL);`);
  return db;
}

/** Every business has its own database file, so one can never query another's records. */
export const businessDb = (dataDir: string, businessId: string) => join(dataDir, "businesses", `${businessId}.db`);

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((done, fail) => scrypt(password, salt, 64, (e, key) => (e ? fail(e) : done(key))));
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const same = (a: string, b: string) => timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));

function startSession(db: DatabaseSync, email: string): { token: string } {
  const token = randomBytes(32).toString("base64url");
  db.prepare("DELETE FROM sessions WHERE expiresAt < ?").run(Date.now());
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run(digest(token), email, Date.now() + SESSION_DAYS * 86_400_000);
  return { token };
}

/** Without a configured code only the very first account can be created. */
export async function signup(db: DatabaseSync, input: { email?: unknown; password?: unknown; business?: unknown; code?: unknown }, requiredCode = "") {
  const email = String(input.email ?? "").trim().toLowerCase();
  const password = String(input.password ?? "");
  const business = String(input.business ?? "").trim();
  const open = !requiredCode && !db.prepare("SELECT 1 FROM users LIMIT 1").get();
  if (!open && !(requiredCode && same(String(input.code ?? ""), requiredCode))) throw new Error("a valid invite code is needed to create an account");
  if (!/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(email) || email.length > 254) throw new Error("enter a valid email address");
  if (password.length < 10 || password.length > 200) throw new Error("use a password of at least 10 characters");
  // The name appears in emails to clients, so it must not be able to carry a link.
  if (!business || business.length > 80 || /:\/\/|www\.|[<>\r\n]/i.test(business)) throw new Error("enter a plain business name of up to 80 characters");
  const salt = randomBytes(16);
  const hash = `${salt.toString("hex")}:${(await derive(password, salt)).toString("hex")}`;
  if (db.prepare("SELECT 1 FROM users WHERE email = ?").get(email)) throw new Error("that email already has an account");
  db.prepare("INSERT INTO users VALUES (?, ?, ?, ?)").run(email, hash, randomUUID(), business);
  return startSession(db, email);
}

const failures = new Map<string, { count: number; until: number }>();
const NOBODY = `${"00".repeat(16)}:${"00".repeat(64)}`;

export async function login(db: DatabaseSync, emailIn: unknown, passwordIn: unknown) {
  const email = String(emailIn ?? "").trim().toLowerCase();
  const key = `${db.location()}:${email}`;
  const seen = failures.get(key);
  if (seen && seen.count >= 5 && Date.now() < seen.until) throw new Error("too many attempts; try again later");
  const row = db.prepare("SELECT hash FROM users WHERE email = ?").get(email) as { hash: string } | undefined;
  // Unknown emails do the same work, so the answer time does not reveal who has an account.
  const [salt, hash] = (row?.hash ?? NOBODY).split(":") as [string, string];
  const ok = timingSafeEqual(await derive(String(passwordIn ?? "").slice(0, 200), Buffer.from(salt, "hex")), Buffer.from(hash, "hex"));
  if (!row || !ok) {
    failures.set(key, { count: (seen && Date.now() < seen.until ? seen.count : 0) + 1, until: Date.now() + 15 * 60_000 });
    throw new Error("wrong email or password");
  }
  failures.delete(key);
  return startSession(db, email);
}

export function userFor(db: DatabaseSync, token: string): User | undefined {
  const row = db.prepare(`SELECT u.email, u.businessId, u.businessName FROM sessions s JOIN users u ON u.email = s.email
    WHERE s.tokenHash = ? AND s.expiresAt > ?`).get(digest(token), Date.now());
  return row ? { ...(row as User) } : undefined;
}
export const logout = (db: DatabaseSync, token: string): void => {
  db.prepare("DELETE FROM sessions WHERE tokenHash = ?").run(digest(token));
};
export const userOfBusiness = (db: DatabaseSync, businessId: string): User | undefined => {
  const row = db.prepare("SELECT email, businessId, businessName FROM users WHERE businessId = ?").get(businessId);
  return row ? { ...(row as User) } : undefined;
};

import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Role = "owner" | "member";
export type User = { email: string; businessId: string; businessName: string; role: Role };
export const SESSION_DAYS = 30;

export function openAccounts(dataDir: string): DatabaseSync {
  mkdirSync(join(dataDir, "businesses"), { recursive: true });
  const db = new DatabaseSync(join(dataDir, "accounts.db"));
  db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS sessions (tokenHash TEXT PRIMARY KEY, email TEXT NOT NULL, expiresAt INTEGER NOT NULL);`);
  upgrade(db);
  return db;
}

const USERS = `CREATE TABLE users (email TEXT PRIMARY KEY, hash TEXT NOT NULL, businessId TEXT NOT NULL, businessName TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner', recovery TEXT NOT NULL DEFAULT '')`;

/** Creates the users table, or rebuilds one from before teammates, when a business could have only one. */
function upgrade(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  const columns = db.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
  if (!columns.length) db.exec(USERS);
  else if (!columns.includes("role")) db.exec(`ALTER TABLE users RENAME TO users_old; ${USERS};
    INSERT INTO users (email, hash, businessId, businessName) SELECT email, hash, businessId, businessName FROM users_old; DROP TABLE users_old`);
  db.exec("COMMIT");
}

/** Every business has its own database file, so one can never query another's records. */
export const businessDb = (dataDir: string, businessId: string) => join(dataDir, "businesses", `${businessId}.db`);

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((done, fail) => scrypt(password, salt, 64, (e, key) => (e ? fail(e) : done(key))));
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const same = (a: string, b: string) => timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));

const isEmail = (email: string) => /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(email) && email.length <= 254;
const clean = (email: unknown) => String(email ?? "").trim().toLowerCase();
function checkPassword(password: string): string {
  if (password.length < 10 || password.length > 200) throw new Error("use a password of at least 10 characters");
  return password;
}
async function hashed(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await derive(password, salt)).toString("hex")}`;
}
async function matches(password: unknown, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(":") as [string, string];
  return timingSafeEqual(await derive(String(password ?? "").slice(0, 200), Buffer.from(salt, "hex")), Buffer.from(hash, "hex"));
}
const newCode = () => randomBytes(12).toString("hex").replace(/(.{6})(?=.)/g, "$1-");
const exists = (db: DatabaseSync, email: string) => !!db.prepare("SELECT 1 FROM users WHERE email = ?").get(email);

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
  if (!isEmail(email)) throw new Error("enter a valid email address");
  checkPassword(password);
  // The name appears in emails to clients, so it must not be able to carry a link.
  if (!business || business.length > 80 || /:\/\/|www\.|[<>\r\n]/i.test(business)) throw new Error("enter a plain business name of up to 80 characters");
  const hash = await hashed(password);
  const recoveryCode = newCode();
  if (exists(db, email)) throw new Error("that email already has an account");
  db.prepare("INSERT INTO users VALUES (?, ?, ?, ?, 'owner', ?)").run(email, hash, randomUUID(), business, digest(recoveryCode));
  return { ...startSession(db, email), recoveryCode };
}

const failures = new Map<string, { count: number; until: number }>();
const NOBODY = `${"00".repeat(16)}:${"00".repeat(64)}`;

/** Five wrong tries lock a key for fifteen minutes. */
async function guarded(db: DatabaseSync, key: string, check: () => Promise<boolean>, message: string): Promise<void> {
  const id = `${db.location()}:${key}`;
  const seen = failures.get(id);
  if (seen && seen.count >= 5 && Date.now() < seen.until) throw new Error("too many attempts; try again later");
  if (!(await check())) {
    failures.set(id, { count: (seen && Date.now() < seen.until ? seen.count : 0) + 1, until: Date.now() + 15 * 60_000 });
    throw new Error(message);
  }
  failures.delete(id);
}

export async function login(db: DatabaseSync, emailIn: unknown, passwordIn: unknown) {
  const email = clean(emailIn);
  const row = db.prepare("SELECT hash FROM users WHERE email = ?").get(email) as { hash: string } | undefined;
  // Unknown emails do the same work, so the answer time does not reveal who has an account.
  await guarded(db, email, async () => (await matches(passwordIn, row?.hash ?? NOBODY)) && !!row, "wrong email or password");
  return startSession(db, email);
}

function signedIn(db: DatabaseSync, token: string): User {
  const user = userFor(db, token);
  if (!user) throw new Error("sign in first");
  return user;
}

/** Keeps this session and ends every other one for the account. */
export async function changePassword(db: DatabaseSync, token: string, current: unknown, next: unknown): Promise<void> {
  const { email } = signedIn(db, token);
  const { hash } = db.prepare("SELECT hash FROM users WHERE email = ?").get(email) as { hash: string };
  await guarded(db, `change:${email}`, () => matches(current, hash), "the current password is wrong");
  db.prepare("UPDATE users SET hash = ? WHERE email = ?").run(await hashed(checkPassword(String(next ?? ""))), email);
  db.prepare("DELETE FROM sessions WHERE email = ? AND tokenHash <> ?").run(email, digest(token));
}

/** Sets a new password with the code shown when the account was made, and issues a fresh code. */
export async function recover(db: DatabaseSync, emailIn: unknown, code: unknown, next: unknown) {
  const email = clean(emailIn);
  const password = checkPassword(String(next ?? ""));
  const row = db.prepare("SELECT recovery FROM users WHERE email = ?").get(email) as { recovery: string } | undefined;
  await guarded(db, `recover:${email}`, async () => !!row?.recovery && same(digest(String(code ?? "").trim()), row.recovery),
    "that email and recovery code do not match");
  const recoveryCode = newCode();
  db.prepare("UPDATE users SET hash = ?, recovery = ? WHERE email = ?").run(await hashed(password), digest(recoveryCode), email);
  db.prepare("DELETE FROM sessions WHERE email = ?").run(email);
  return { ...startSession(db, email), recoveryCode };
}

function ownerOnly(db: DatabaseSync, token: string): User {
  const user = signedIn(db, token);
  if (user.role !== "owner") throw new Error("only the owner can manage teammates");
  return user;
}
/** The owner sets a first password and passes it on; the teammate changes it after signing in. */
export async function addMember(db: DatabaseSync, token: string, emailIn: unknown, passwordIn: unknown): Promise<void> {
  const boss = ownerOnly(db, token);
  const email = clean(emailIn);
  if (!isEmail(email)) throw new Error("enter a valid email address");
  const hash = await hashed(checkPassword(String(passwordIn ?? "")));
  if (exists(db, email)) throw new Error("that email already has an account");
  db.prepare("INSERT INTO users VALUES (?, ?, ?, ?, 'member', '')").run(email, hash, boss.businessId, boss.businessName);
}
export function removeMember(db: DatabaseSync, token: string, emailIn: unknown): void {
  const boss = ownerOnly(db, token);
  const email = clean(emailIn);
  const removed = db.prepare("DELETE FROM users WHERE email = ? AND businessId = ? AND role = 'member'").run(email, boss.businessId);
  if (!removed.changes) throw new Error("that is not a teammate of yours");
  db.prepare("DELETE FROM sessions WHERE email = ?").run(email);
}
export const members = (db: DatabaseSync, businessId: string) =>
  db.prepare("SELECT email, role FROM users WHERE businessId = ? ORDER BY rowid").all(businessId).map((r) => ({ ...r }) as { email: string; role: Role });

export function userFor(db: DatabaseSync, token: string): User | undefined {
  const row = db.prepare(`SELECT u.email, u.businessId, u.businessName, u.role FROM sessions s JOIN users u ON u.email = s.email
    WHERE s.tokenHash = ? AND s.expiresAt > ?`).get(digest(token), Date.now());
  return row ? { ...(row as User) } : undefined;
}
export const logout = (db: DatabaseSync, token: string): void => {
  db.prepare("DELETE FROM sessions WHERE tokenHash = ?").run(digest(token));
};
export const userOfBusiness = (db: DatabaseSync, businessId: string): User | undefined => {
  const row = db.prepare("SELECT email, businessId, businessName, role FROM users WHERE businessId = ? AND role = 'owner'").get(businessId);
  return row ? { ...(row as User) } : undefined;
};

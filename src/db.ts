import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;
export type Invoice = {
  id: string; client: string; amountPaise: number; dueDate: string;
  status: "open" | "paid" | "disputed"; pausedUntil: string | null; email: string; phone: string;
};
export type Overdue = Invoice & { outstandingPaise: number; daysOverdue: number; remindersSent: number };
export type Reply = { id: string; invoiceId: string; text: string };
export type QueueKind = "discount" | "final_notice" | "mark_paid" | "dispute" | "unclear";
export type QueueState = "pending" | "approved" | "fulfilled" | "dismissed";
export type QueueItem = { id: number; sourceId: string; invoiceId: string; kind: QueueKind; reason: string; state: QueueState };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, client TEXT NOT NULL, amountPaise INTEGER NOT NULL,
  dueDate TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', pausedUntil TEXT);
CREATE TABLE IF NOT EXISTS payments (paymentId TEXT PRIMARY KEY, invoiceId TEXT NOT NULL, paise INTEGER NOT NULL, paidOn TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS outbox (key TEXT PRIMARY KEY, invoiceId TEXT NOT NULL, body TEXT NOT NULL, receipt TEXT NOT NULL, sentAt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS blocked (key TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS replies (id TEXT PRIMARY KEY, invoiceId TEXT NOT NULL, text TEXT NOT NULL,
  receivedAt TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', intent TEXT);
CREATE TABLE IF NOT EXISTS decisions (replyId TEXT PRIMARY KEY, intent TEXT NOT NULL, promisedDate TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS queue (id INTEGER PRIMARY KEY, sourceId TEXT UNIQUE NOT NULL, invoiceId TEXT NOT NULL,
  kind TEXT NOT NULL, reason TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending');
CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export function openDb(path: string): Db {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA);
  // Columns added after the first release, so older ledgers keep working.
  const have = new Set(db.prepare("PRAGMA table_info(invoices)").all().map((c) => c.name));
  for (const column of ["email", "phone"]) {
    if (!have.has(column)) db.exec(`ALTER TABLE invoices ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
  }
  return db;
}

const now = () => new Date().toISOString();
const rows = <T>(db: Db, sql: string, ...args: (string | number)[]) =>
  db.prepare(sql).all(...args).map((r) => ({ ...r }) as T);

export function isDate(s: string): boolean {
  const t = Date.parse(`${s}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(t) && new Date(t).toISOString().startsWith(s);
}

export type Contact = { email?: string; phone?: string };
function cleanContact(c: Contact): { email: string; phone: string } {
  const email = (c.email ?? "").trim().toLowerCase();
  if (email && !(/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(email) && email.length <= 254)) throw new Error("that email address does not look right");
  let phone = (c.phone ?? "").replace(/[\s()-]/g, "");
  if (phone && !/^\+?\d{8,15}$/.test(phone)) throw new Error("phone must be 8 to 15 digits");
  if (/^\d{10}$/.test(phone)) phone = `91${phone}`; // an Indian number written without its country code
  return { email, phone: phone.replace("+", "") };
}

export function addInvoice(db: Db, i: { id: string; client: string; amountPaise: number; dueDate: string } & Contact): void {
  if (!i.id || !i.client) throw new Error("invoice id and client are required");
  if (i.id.length > 40 || i.client.length > 120 || /[:<>\r\n]/.test(i.id)) throw new Error("invoice id or client name is too long or has characters that are not allowed");
  if (!Number.isSafeInteger(i.amountPaise) || i.amountPaise <= 0) throw new Error("amount must be positive whole paise");
  if (!isDate(i.dueDate)) throw new Error("due date must be YYYY-MM-DD");
  const { email, phone } = cleanContact(i);
  if (getInvoice(db, i.id)) throw new Error(`invoice ${i.id} already exists`);
  db.prepare("INSERT INTO invoices (id, client, amountPaise, dueDate, email, phone) VALUES (?, ?, ?, ?, ?, ?)").run(i.id, i.client, i.amountPaise, i.dueDate, email, phone);
}

export function setContact(db: Db, id: string, c: Contact): void {
  if (!getInvoice(db, id)) throw new Error("unknown invoice");
  const { email, phone } = cleanContact(c);
  db.prepare("UPDATE invoices SET email = ?, phone = ? WHERE id = ?").run(email, phone, id);
}

export const getInvoice = (db: Db, id: string): Invoice | undefined => rows<Invoice>(db, "SELECT * FROM invoices WHERE id = ?", id)[0];
export const listInvoices = (db: Db): Invoice[] => rows<Invoice>(db, "SELECT * FROM invoices ORDER BY id");

export function outstandingPaise(db: Db, invoiceId: string): number {
  const [r] = rows<{ left: number }>(db,
    "SELECT amountPaise - COALESCE((SELECT SUM(paise) FROM payments WHERE invoiceId = i.id), 0) AS left FROM invoices i WHERE id = ?", invoiceId);
  if (!r) throw new Error(`unknown invoice ${invoiceId}`);
  return r.left;
}

export function addPayment(db: Db, p: { paymentId: string; invoiceId: string; paise: number; paidOn: string }): "added" | "duplicate" {
  if (!p.paymentId) throw new Error("payment id is required");
  if (!Number.isSafeInteger(p.paise) || p.paise <= 0) throw new Error("payment must be positive whole paise");
  if (!isDate(p.paidOn)) throw new Error("payment date must be YYYY-MM-DD");
  db.exec("BEGIN IMMEDIATE");
  try {
    const [old] = rows<typeof p>(db, "SELECT * FROM payments WHERE paymentId = ?", p.paymentId);
    let out: "added" | "duplicate" = "duplicate";
    if (old) {
      if (old.invoiceId !== p.invoiceId || old.paise !== p.paise || old.paidOn !== p.paidOn)
        throw new Error(`payment id ${p.paymentId} already used with different details`);
    } else {
      const left = outstandingPaise(db, p.invoiceId);
      if (p.paise > left) throw new Error(`overpayment: only ${left} paise is outstanding`);
      db.prepare("INSERT INTO payments VALUES (?, ?, ?, ?)").run(p.paymentId, p.invoiceId, p.paise, p.paidOn);
      if (p.paise === left) db.prepare("UPDATE invoices SET status = 'paid' WHERE id = ?").run(p.invoiceId);
      out = "added";
    }
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export const markDisputed = (db: Db, id: string): void => {
  db.prepare("UPDATE invoices SET status = 'disputed' WHERE id = ? AND status = 'open'").run(id);
};
export const resolveDispute = (db: Db, id: string): void => {
  db.prepare("UPDATE invoices SET status = 'open' WHERE id = ? AND status = 'disputed'").run(id);
};
export const pause = (db: Db, client: string, until: string): void => {
  if (!isDate(until)) throw new Error("pause date must be YYYY-MM-DD");
  db.prepare("UPDATE invoices SET pausedUntil = ? WHERE lower(client) = lower(?)").run(until, client);
};

export const pauseInvoice = (db: Db, id: string, until: string): void => {
  if (!isDate(until)) throw new Error("pause date must be YYYY-MM-DD");
  db.prepare("UPDATE invoices SET pausedUntil = ? WHERE id = ?").run(until, id);
};

/** The first decision about a reply wins, so a retry after a crash acts the same way. */
export function decideReply(db: Db, replyId: string, d?: { intent: string; promisedDate: string }) {
  if (d) db.prepare("INSERT OR IGNORE INTO decisions VALUES (?, ?, ?)").run(replyId, d.intent, d.promisedDate);
  return rows<{ intent: string; promisedDate: string }>(db, "SELECT intent, promisedDate FROM decisions WHERE replyId = ?", replyId)[0];
}

export function listOverdue(db: Db, today: string): Overdue[] {
  return rows<Invoice & { remindersSent: number }>(db,
    `SELECT i.*, (SELECT COUNT(*) FROM outbox o WHERE (o.invoiceId = i.id OR instr(o.receipt, '"invoice":' || json_quote(i.id)) > 0)
       AND (o.key LIKE '%:reminder:%' OR o.key LIKE '%:firm_reminder:%')) AS remindersSent
     FROM invoices i WHERE status = 'open' AND dueDate < ? AND (pausedUntil IS NULL OR pausedUntil < ?) ORDER BY dueDate, id`,
    today, today,
  ).map((i) => ({
    ...i,
    outstandingPaise: outstandingPaise(db, i.id),
    daysOverdue: Math.round((Date.parse(today) - Date.parse(i.dueDate)) / 86_400_000),
  }));
}

export function send(db: Db, m: { key: string; invoiceId: string; body: string; receipt: object }): "sent" | "duplicate" {
  const { changes } = db.prepare("INSERT OR IGNORE INTO outbox VALUES (?, ?, ?, ?, ?)")
    .run(m.key, m.invoiceId, m.body, JSON.stringify(m.receipt), now());
  if (changes) return "sent";
  db.prepare("INSERT INTO blocked VALUES (?, ?)").run(m.key, now());
  return "duplicate";
}
export const blockedAttempts = (db: Db): number => rows<{ n: number }>(db, "SELECT COUNT(*) AS n FROM blocked")[0]!.n;
export const sentFor = (db: Db, invoiceId: string) =>
  rows<{ key: string; body: string; receipt: string; sentAt: string }>(db,
    // A combined message is stored under one invoice and lists the others it covers.
    "SELECT key, body, receipt, sentAt FROM outbox WHERE invoiceId = ? OR instr(receipt, ?) > 0 ORDER BY sentAt, key",
    invoiceId, `"invoice":${JSON.stringify(invoiceId)}`);

export function receiveReply(db: Db, r: Reply): "received" | "duplicate" {
  const { changes } = db.prepare("INSERT OR IGNORE INTO replies (id, invoiceId, text, receivedAt) VALUES (?, ?, ?, ?)")
    .run(r.id, r.invoiceId, r.text, now());
  return changes ? "received" : "duplicate";
}
export function nextReply(db: Db): Reply | undefined {
  const [r] = rows<Reply>(db, "SELECT id, invoiceId, text FROM replies WHERE status <> 'done' ORDER BY receivedAt, id LIMIT 1");
  if (r) db.prepare("UPDATE replies SET status = 'processing' WHERE id = ?").run(r.id);
  return r;
}
/** A reply nobody has acted on yet. It may say the bill is paid, so nothing is chased until it is read. */
export const unreadReply = (db: Db, invoiceId: string): boolean =>
  !!db.prepare("SELECT 1 FROM replies WHERE invoiceId = ? AND status <> 'done'").get(invoiceId);
export const finishReply = (db: Db, id: string, intent: string): void => {
  db.prepare("UPDATE replies SET status = 'done', intent = ? WHERE id = ?").run(intent, id);
};

export const queueOwner = (db: Db, q: { sourceId: string; invoiceId: string; kind: QueueKind; reason: string }): void => {
  db.prepare("INSERT OR IGNORE INTO queue (sourceId, invoiceId, kind, reason) VALUES (?, ?, ?, ?)")
    .run(q.sourceId, q.invoiceId, q.kind, q.reason);
};
export const listQueue = (db: Db): QueueItem[] => rows<QueueItem>(db, "SELECT * FROM queue ORDER BY id");
export function decide(db: Db, id: number, d: "approved" | "dismissed"): QueueState {
  db.prepare("UPDATE queue SET state = ? WHERE id = ? AND state = 'pending'").run(d, id);
  const [r] = rows<{ state: QueueState }>(db, "SELECT state FROM queue WHERE id = ?", id);
  if (!r) throw new Error(`unknown queue item ${id}`);
  return r.state;
}
export const fulfil = (db: Db, id: number): void => {
  db.prepare("UPDATE queue SET state = 'fulfilled' WHERE id = ? AND state = 'approved'").run(id);
};

export type Settings = { language: string; upi: string; payee: string };
export function settings(db: Db): Settings {
  const saved = Object.fromEntries(rows<{ name: string; value: string }>(db, "SELECT * FROM settings").map((r) => [r.name, r.value]));
  return { language: saved.language ?? "en", upi: saved.upi ?? "", payee: saved.payee ?? "" };
}
export function saveSettings(db: Db, s: Settings): void {
  if (!["en", "hinglish", "hi"].includes(s.language)) throw new Error("unknown language");
  const upi = s.upi.trim();
  if (upi && !/^[\w.-]{2,}@[a-z][a-z0-9.-]{1,}$/i.test(upi)) throw new Error("that UPI ID does not look right, for example name@bank");
  for (const [name, value] of Object.entries({ ...s, upi })) db.prepare("INSERT OR REPLACE INTO settings VALUES (?, ?)").run(name, value);
}

/** Dates clients have promised to pay by, newest reply last. */
export const promises = (db: Db) => rows<{ invoiceId: string; client: string; promisedDate: string }>(db,
  `SELECT r.invoiceId, i.client, d.promisedDate FROM decisions d JOIN replies r ON r.id = d.replyId JOIN invoices i ON i.id = r.invoiceId
   WHERE d.intent = 'promise' AND d.promisedDate <> '' ORDER BY r.receivedAt`);
/** True when this client gave a date that has passed and that bill is still unpaid. */
export const brokenPromise = (db: Db, client: string, day: string): boolean =>
  promises(db).some((p) => p.client.toLowerCase() === client.toLowerCase() && p.promisedDate < day && outstandingPaise(db, p.invoiceId) > 0);

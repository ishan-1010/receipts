import type { Db } from "./db.ts";
import * as d from "./db.ts";

/** Email delivery through Resend. A message is written to the outbox first and delivered from there. */
export type Business = { id: string; name: string; email: string };
export type MailConfig = { key: string; from: string; url: string };
export type Delivery = { key: string; channel: string; status: "sent" | "retry" | "failed" | "skipped" | "manual"; attempts: number; detail: string; nextAt: number; firstAt: number; at: string };

export const mailConfig = (): MailConfig | null =>
  process.env.RESEND_API_KEY && process.env.EMAIL_FROM
    ? { key: process.env.RESEND_API_KEY, from: process.env.EMAIL_FROM, url: process.env.RESEND_URL || "https://api.resend.com/emails" }
    : null;

const HOUR = 3_600_000;
const CHASES = ["friendly_reminder", "firm_reminder", "final_notice", "statement", "firm_statement"];

function init(db: Db) {
  db.exec(`CREATE TABLE IF NOT EXISTS deliveries (key TEXT PRIMARY KEY, channel TEXT NOT NULL, status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT '', nextAt INTEGER NOT NULL DEFAULT 0, firstAt INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL)`);
}
export function deliveries(db: Db): Delivery[] {
  init(db);
  return db.prepare("SELECT * FROM deliveries").all().map((r) => ({ ...r }) as unknown as Delivery);
}
function record(db: Db, r: Pick<Delivery, "key" | "status"> & Partial<Delivery>) {
  db.prepare("INSERT OR REPLACE INTO deliveries VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(r.key, r.channel ?? "email", r.status, r.attempts ?? 0, r.detail ?? "", r.nextAt ?? 0, r.firstAt ?? 0, new Date().toISOString());
}

const known = (db: Db, key: string) => {
  if (!db.prepare("SELECT 1 FROM outbox WHERE key = ?").get(key)) throw new Error("unknown message");
  return deliveries(db).find((r) => r.key === key);
};
/** The owner asked for this one to be emailed, however old it is. */
export function retry(db: Db, key: string): void {
  if (known(db, key)?.status === "sent") throw new Error("that message was already emailed");
  record(db, { key, status: "retry" });
}
/** The owner opened this message in their own app, so it must not also be emailed. */
export function handoff(db: Db, key: string, channel: string): void {
  if (channel !== "whatsapp" && channel !== "mailto") throw new Error("unknown channel");
  if (known(db, key)?.status !== "sent") record(db, { key, channel, status: "manual" });
}

/** Why a written message should no longer go out, or "". The ledger may have changed since it was written. */
function stale(db: Db, inv: d.Invoice, receipt: { template: string; amountPaise: number; lines?: { invoice: string; amountPaise: number }[] }): string {
  const chase = CHASES.includes(receipt.template);
  if (!chase && receipt.template !== "reference_request") return "";
  for (const line of receipt.lines ?? [{ invoice: inv.id, amountPaise: receipt.amountPaise }]) {
    const now = d.getInvoice(db, line.invoice)!;
    const left = d.outstandingPaise(db, now.id);
    if (left <= 0) return "paid since this was written";
    if (!chase) continue;
    if (now.status !== "open") return `invoice is now ${now.status}`;
    if (d.listQueue(db).some((q) => q.invoiceId === now.id && q.state === "pending" && q.kind !== "final_notice")) return "a reply is waiting for your review";
    if (now.pausedUntil && now.pausedUntil >= new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" })) return "invoice is now paused";
    if (left !== line.amountPaise) return "balance changed since this was written";
  }
  return "";
}

export async function deliver(db: Db, business: Business, cfg: MailConfig, now = Date.now(), fetcher: typeof fetch = fetch): Promise<void> {
  init(db);
  const due = db.prepare(`SELECT o.key, o.invoiceId, o.body, o.receipt, o.sentAt, r.status, r.attempts, r.firstAt FROM outbox o
    LEFT JOIN deliveries r ON r.key = o.key WHERE r.key IS NULL OR (r.status = 'retry' AND r.nextAt <= ?) ORDER BY o.sentAt, o.key`).all(now) as any[];
  for (const m of due) {
    const inv = d.getInvoice(db, m.invoiceId)!;
    const receipt = JSON.parse(m.receipt);
    // Held, not skipped: once the reply is read, the checks below decide.
    if (CHASES.includes(receipt.template) && (receipt.lines ?? [{ invoice: inv.id }]).some((l: { invoice: string }) => d.unreadReply(db, l.invoice))) continue;
    const skip = !m.status && now - Date.parse(m.sentAt) > HOUR ? "written before email was connected"
      : !inv.email ? "no email address for this client"
      : stale(db, inv, receipt);
    if (skip) { record(db, { key: m.key, status: "skipped", detail: skip }); continue; }
    const attempts = (m.attempts ?? 0) + 1, firstAt = m.firstAt || now;
    // The provider forgets idempotency keys after a day; sending again after that could repeat the email.
    if (now - firstAt > 23 * HOUR) { record(db, { key: m.key, status: "failed", detail: "could not confirm delivery within a day; check before sending again" }); continue; }
    let status: Delivery["status"] = "sent", detail = inv.email, temporary = false;
    try {
      const res = await fetcher(cfg.url, {
        method: "POST",
        headers: { authorization: `Bearer ${cfg.key}`, "content-type": "application/json", "idempotency-key": `${business.id}/${m.key}` },
        body: JSON.stringify({ from: cfg.from, to: [inv.email], reply_to: business.email, subject: `${business.name}: ${JSON.parse(m.receipt).lines ? "your open invoices" : `invoice ${inv.id}`}`, text: `${m.body}\n\n${business.name}` }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const reason = ((await res.json().catch(() => ({}))) as { message?: string; name?: string });
        temporary = res.status === 429 || res.status >= 500 || reason.name === "concurrent_idempotent_requests";
        status = "failed";
        detail = reason.message ?? `the email provider answered ${res.status}`;
      }
    } catch (e) {
      temporary = true;
      status = "failed";
      detail = (e as Error).message;
    }
    if (temporary && attempts < 5) status = "retry";
    record(db, { key: m.key, status, detail: detail.slice(0, 300), attempts, firstAt, nextAt: status === "retry" ? now + 2 ** attempts * 30_000 : 0 });
  }
}

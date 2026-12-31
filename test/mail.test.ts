import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { importCsv } from "../src/csv.ts";
import * as d from "../src/db.ts";
import * as mail from "../src/mail.ts";
import { render } from "../src/render.ts";

const biz = { id: "b1", name: "Studio One", email: "owner@example.com" };
const cfg = { key: "test-key", from: "bills@example.com", url: "https://mail.invalid/send" };

function setup(email = "asha@example.com") {
  const db = d.openDb(join(mkdtempSync(join(tmpdir(), "receipts-mail-")), "r.db"));
  d.addInvoice(db, { id: "A1", client: "Asha", amountPaise: 100_000, dueDate: "2026-12-01", email });
  const m = render("friendly_reminder", { client: "Asha", amountPaise: 100_000, invoice: "A1", dueDate: "2026-12-01" });
  d.send(db, { key: "A1:reminder:1", invoiceId: "A1", ...m });
  return db;
}
const fake = (...statuses: number[]) => {
  const calls: { headers: any; body: any }[] = [];
  const fetcher = (async (_url: string, init: any) => {
    calls.push({ headers: init.headers, body: JSON.parse(init.body) });
    const status = statuses.shift() ?? 200;
    return new Response(JSON.stringify(status === 200 ? { id: "x" } : { message: `refused ${status}` }), { status });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
};
const status = (db: d.Db) => mail.deliveries(db)[0]!;

test("a message is emailed once, with an idempotency key and a reply address", async () => {
  const db = setup(), { calls, fetcher } = fake();
  await mail.deliver(db, biz, cfg, Date.now(), fetcher);
  await mail.deliver(db, biz, cfg, Date.now(), fetcher);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.headers["idempotency-key"], "b1/A1:reminder:1");
  assert.deepEqual(calls[0]!.body.to, ["asha@example.com"]);
  assert.equal(calls[0]!.body.reply_to, biz.email);
  assert.match(calls[0]!.body.subject, /Studio One.*A1/);
  assert.match(calls[0]!.body.text, /₹1,000[\s\S]*Studio One$/);
  assert.equal(status(db).status, "sent");
});

test("a busy provider is retried later with the same key; a refusal is not", async () => {
  const db = setup(), { calls, fetcher } = fake(500, 200);
  const at = Date.now();
  await mail.deliver(db, biz, cfg, at, fetcher);
  assert.equal(status(db).status, "retry");
  await mail.deliver(db, biz, cfg, at + 1000, fetcher);
  assert.equal(calls.length, 1, "waits before retrying");
  await mail.deliver(db, biz, cfg, at + 120_000, fetcher);
  assert.equal(status(db).status, "sent");
  assert.equal(calls[1]!.headers["idempotency-key"], calls[0]!.headers["idempotency-key"]);

  const refused = setup(), no = fake(422);
  await mail.deliver(refused, biz, cfg, Date.now(), no.fetcher);
  await mail.deliver(refused, biz, cfg, Date.now() + 600_000, no.fetcher);
  assert.equal(no.calls.length, 1);
  assert.equal(status(refused).status, "failed");
  assert.match(status(refused).detail, /refused 422/);
});

test("nothing stale is emailed: paid since writing, written long ago, or no address", async () => {
  const paid = setup(), a = fake();
  d.addPayment(paid, { paymentId: "P", invoiceId: "A1", paise: 100_000, paidOn: "2026-12-30" });
  await mail.deliver(paid, biz, cfg, Date.now(), a.fetcher);
  assert.equal(status(paid).status, "skipped");

  const old = setup();
  await mail.deliver(old, biz, cfg, Date.now() + 2 * 3_600_000, a.fetcher);
  assert.equal(status(old).status, "skipped");

  const none = setup("");
  await mail.deliver(none, biz, cfg, Date.now(), a.fetcher);
  assert.match(status(none).detail, /no email/);
  assert.equal(a.calls.length, 0);

  d.setContact(none, "A1", { email: "asha@example.com", phone: "" });
  mail.retry(none, "A1:reminder:1");
  await mail.deliver(none, biz, cfg, Date.now(), a.fetcher);
  assert.equal(status(none).status, "sent");
});

test("a message the owner opened by hand is not emailed again", async () => {
  const db = setup(), a = fake();
  mail.handoff(db, "A1:reminder:1", "whatsapp");
  await mail.deliver(db, biz, cfg, Date.now(), a.fetcher);
  assert.equal(a.calls.length, 0);
  assert.equal(status(db).channel, "whatsapp");
  assert.throws(() => mail.handoff(db, "nope", "whatsapp"), /unknown message/);
});

test("contacts are checked and Indian mobile numbers get the country code", () => {
  const db = d.openDb(join(mkdtempSync(join(tmpdir(), "receipts-csv-")), "r.db"));
  const out = importCsv(db, "invoice_id,client,amount,due_date,email,phone\nA,Asha,10,2026-12-01,a@example.com,98765 43210\nB,Bo,10,2026-12-01,bad,\nC,Cy,10,2026-12-01,,\nA,Asha,10,2026-12-01,,");
  assert.equal(out.added, 2);
  assert.match(out.rejected[0]!.reason, /email/);
  assert.match(out.rejected[1]!.reason, /already exists/);
  assert.equal(d.getInvoice(db, "A")!.phone, "919876543210");
  assert.equal(importCsv(db, "invoice_id,client,amount,due_date\nD,Di,10,2026-12-01").added, 1);
});

test("a reminder is not emailed while the client's reply is unread or waiting for the owner", async () => {
  const db = setup(), { calls, fetcher } = fake();
  d.receiveReply(db, { id: "r1", invoiceId: "A1", text: "already paid" });
  await mail.deliver(db, biz, cfg, Date.now(), fetcher);
  assert.equal(calls.length, 0);
  assert.equal(mail.deliveries(db).length, 0); // only held back until it is read
  d.queueOwner(db, { sourceId: "r1", invoiceId: "A1", kind: "mark_paid", reason: "already paid" });
  d.finishReply(db, "r1", "paid_claim");
  await mail.deliver(db, biz, cfg, Date.now(), fetcher);
  assert.equal(calls.length, 0);
  assert.equal(status(db).status, "skipped");
  assert.match(status(db).detail, /reply/);
});

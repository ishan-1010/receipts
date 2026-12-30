import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as d from "../src/db.ts";
import { importCsv } from "../src/csv.ts";

const fresh = () => {
  const path = join(mkdtempSync(join(tmpdir(), "receipts-")), "r.db");
  const db = d.openDb(path);
  d.addInvoice(db, { id: "INV-1", client: "Sharma", amountPaise: 1200000, dueDate: "2026-12-01" });
  return { db, path };
};
const msg = { key: "INV-1:reminder:1", invoiceId: "INV-1", body: "hello", receipt: {} };
const pay = { paymentId: "P1", invoiceId: "INV-1", paise: 500000, paidOn: "2026-12-20" };

test("a repeated send is blocked and counted, and survives reopening", () => {
  const { db, path } = fresh();
  assert.equal(d.send(db, msg), "sent");
  assert.equal(d.send(db, msg), "duplicate");
  assert.equal(d.blockedAttempts(db), 1);
  const again = d.openDb(path);
  assert.equal(d.sentFor(again, "INV-1").length, 1);
});

test("only payments mark an invoice paid, and bad payments are refused", () => {
  const { db } = fresh();
  assert.equal(d.addPayment(db, pay), "added");
  assert.equal(d.addPayment(db, pay), "duplicate");
  assert.equal(d.outstandingPaise(db, "INV-1"), 700000);
  assert.throws(() => d.addPayment(db, { ...pay, paise: 1 }), /different details/);
  assert.throws(() => d.addPayment(db, { ...pay, paymentId: "P2", paise: 700001 }), /overpayment/);
  for (const paise of [0, -5, 1.5]) assert.throws(() => d.addPayment(db, { ...pay, paymentId: "P3", paise }), /whole paise/);
  assert.throws(() => d.addPayment(db, { ...pay, paymentId: "P4", invoiceId: "NOPE" }), /unknown invoice/);
  assert.equal(d.getInvoice(db, "INV-1")!.status, "open");
  d.addPayment(db, { ...pay, paymentId: "P5", paise: 700000 });
  assert.equal(d.getInvoice(db, "INV-1")!.status, "paid");
  d.markDisputed(db, "INV-1"); d.resolveDispute(db, "INV-1");
  assert.equal(d.getInvoice(db, "INV-1")!.status, "paid");
});

test("overdue list skips disputed and paused invoices and shows the balance", () => {
  const { db } = fresh();
  d.addPayment(db, pay);
  const [row] = d.listOverdue(db, "2026-12-30");
  assert.deepEqual([row!.outstandingPaise, row!.daysOverdue, row!.remindersSent], [700000, 29, 0]);
  d.pause(db, "Sharma", "2026-12-31");
  assert.equal(d.listOverdue(db, "2026-12-31").length, 0);
  assert.equal(d.listOverdue(db, "2027-01-01").length, 1);
  d.markDisputed(db, "INV-1");
  assert.equal(d.listOverdue(db, "2027-01-01").length, 0);
});

test("a reply is stored once and stays pending work until finished", () => {
  const { db, path } = fresh();
  const r = { id: "r1", invoiceId: "INV-1", text: "I already paid" };
  assert.equal(d.receiveReply(db, r), "received");
  assert.equal(d.receiveReply(db, r), "duplicate");
  assert.equal(d.nextReply(db)!.id, "r1");
  const restarted = d.openDb(path);
  assert.equal(d.nextReply(restarted)!.id, "r1");
  d.finishReply(restarted, "r1", "paid_claim");
  assert.equal(d.nextReply(restarted), undefined);
});

test("an owner item is queued once and can be decided once", () => {
  const { db } = fresh();
  const q = { sourceId: "r1", invoiceId: "INV-1", kind: "dispute" as const, reason: "work incomplete" };
  d.queueOwner(db, q); d.queueOwner(db, q);
  const rows = d.listQueue(db);
  assert.equal(rows.length, 1);
  assert.equal(d.decide(db, rows[0]!.id, "approved"), "approved");
  assert.equal(d.decide(db, rows[0]!.id, "dismissed"), "approved");
  d.fulfil(db, rows[0]!.id);
  assert.equal(d.decide(db, rows[0]!.id, "approved"), "fulfilled");
});

test("CSV import adds good rows and reports bad ones", () => {
  const { db } = fresh();
  const out = importCsv(db, "invoice_id,client,amount,due_date\nINV-201,Rahul,85000,2026-11-15\nINV-202,Ana,-1,2026-12-01\nINV-203,Ana,10.50,2026-02-30\nINV-1,Dup,5,2026-12-01\nINV-204,\"Rao, K\",1,2026-12-01\n");
  assert.equal(out.added, 2);
  assert.deepEqual(out.rejected.map((r) => r.line), [3, 4, 5]);
  assert.equal(d.getInvoice(db, "INV-201")!.amountPaise, 8500000);
  assert.equal(d.getInvoice(db, "INV-204")!.client, "Rao, K");
  assert.throws(() => importCsv(db, "a,b\n1,2"), /header/);
});

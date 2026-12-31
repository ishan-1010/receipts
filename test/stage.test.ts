import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as auth from "../src/auth.ts";
import * as d from "../src/db.ts";
import { prepareStage, STAGE_LOGIN } from "../src/stage.ts";
import { today } from "../src/agents.ts";

const ledger = async (dir: string) => {
  const accounts = auth.openAccounts(dir);
  const { token } = await auth.login(accounts, STAGE_LOGIN.email, STAGE_LOGIN.password);
  return d.openDb(auth.businessDb(dir, auth.userFor(accounts, token)!.businessId));
};

test("every rehearsal starts from the same untouched sample ledger", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "receipts-stage-")), "stage");
  await prepareStage(dir);
  d.addPayment(await ledger(dir), { paymentId: "REHEARSAL", invoiceId: "INV-102", paise: 100, paidOn: "2026-12-30" });

  await prepareStage(dir);
  const db = await ledger(dir);
  assert.equal(d.listInvoices(db).length, 8);
  assert.equal(d.outstandingPaise(db, "INV-102"), 120_000_00);
});

test("the busy ledger looks like a year of trade and can reach nobody", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "receipts-busy-")), "stage");
  await prepareStage(dir, "busy");
  const db = await ledger(dir);
  const all = d.listInvoices(db);
  assert.ok(all.length >= 150, `${all.length} invoices`);
  assert.ok(new Set(all.map((i) => i.client)).size >= 30);
  assert.ok(all.every((i) => !i.email && !i.phone), "invented clients must have no contact details");
  assert.ok(all.filter((i) => i.status === "paid").length >= 50);
  assert.ok(d.listOverdue(db, today()).length >= 40);
  assert.ok(all.some((i) => i.status === "disputed"));
  assert.ok(d.listQueue(db).filter((q) => q.state === "pending").length >= 3);
  assert.ok(d.listOverdue(db, today()).some((i) => i.remindersSent > 0), "some bills were already chased");
  assert.equal(d.nextReply(db), undefined, "past replies must not be read again");
});

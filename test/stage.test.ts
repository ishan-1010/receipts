import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as auth from "../src/auth.ts";
import * as d from "../src/db.ts";
import { prepareStage, STAGE_LOGIN } from "../src/stage.ts";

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

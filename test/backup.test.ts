import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as auth from "../src/auth.ts";
import { backup } from "../src/backup.ts";
import * as d from "../src/db.ts";

test("a backup holds the accounts and every business ledger", async () => {
  const dir = mkdtempSync(join(tmpdir(), "receipts-bk-"));
  const accounts = auth.openAccounts(dir);
  const { token } = await auth.signup(accounts, { email: "o@example.com", password: "a long password", business: "One" });
  const id = auth.userFor(accounts, token)!.businessId;
  d.addInvoice(d.openDb(auth.businessDb(dir, id)), { id: "A", client: "Asha", amountPaise: 100, dueDate: "2026-12-01" });
  const to = backup(dir);
  assert.equal(auth.userFor(auth.openAccounts(to), token)?.businessName, "One");
  assert.equal(d.listInvoices(d.openDb(auth.businessDb(to, id))).length, 1);
});

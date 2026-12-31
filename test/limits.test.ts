import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as d from "../src/db.ts";
import * as jobs from "../src/jobs.ts";
import { limitsIn } from "../src/limits.ts";
import { planJob } from "../src/planner.ts";
import { toolModel } from "./fake.ts";

const today = "2026-12-30";
const why = (text: string, daysOverdue: number, rupees: number) => limitsIn(text)({ daysOverdue, outstandingPaise: rupees * 100 });

test("day and amount limits in the owner's words are read", () => {
  assert.equal(why("Remind everyone more than 30 days overdue, but skip disputes.", 29, 1), "not more than 30 days overdue (29 days)");
  assert.equal(why("Remind everyone more than 30 days overdue", 31, 1), "");
  assert.equal(why("chase invoices at least 30 days late", 30, 1), "");
  assert.equal(why("Chase overdue invoices above ₹50,000. Leave Sharma until Monday.", 9, 50_000), "not above ₹50,000 (₹50,000 owed)");
  assert.equal(why("chase bills over Rs 1 lakh", 9, 120_000), "");
  assert.equal(why("chase bills over 50k", 9, 40_000), "not above ₹50,000 (₹40,000 owed)");
  assert.equal(why("chase over 30 days and above ₹50,000", 40, 100), "not above ₹50,000 (₹100 owed)");
});

test("when the wording is not a plain limit, code does not guess", () => {
  for (const text of ["skip anything above ₹50,000", "chase everyone except those over 30 days", "do not chase bills older than 30 days",
    "above ₹50,000 or more than 30 days", "which client owes the most?"]) assert.equal(why(text, 1, 1), "", text);
});

const fresh = () => {
  const db = d.openDb(join(mkdtempSync(join(tmpdir(), "receipts-")), "r.db"));
  d.addInvoice(db, { id: "OLD", client: "Sharma", amountPaise: 8_000_000, dueDate: "2026-11-01" });
  d.addInvoice(db, { id: "NEW", client: "Khan", amountPaise: 8_000_000, dueDate: "2026-12-15" });
  return db;
};
const model = (...calls: [string, Record<string, string>][]) =>
  ({ today, providerFromModel: () => toolModel(() => calls.map(([name, args]) => ({ name, arguments: args }))) });

test("an invoice outside the limit is left out even if the model picks it, with the code's reason", async () => {
  const db = fresh();
  const job = jobs.createJob(db, "Remind everyone more than 30 days overdue");
  await planJob(db, job, model(["add_to_plan", { invoiceId: "OLD", action: "reminder" }], ["add_to_plan", { invoiceId: "NEW", action: "reminder" }],
    ["skip", { invoiceId: "NEW", reason: "made up reason" }]));
  assert.deepEqual(jobs.listItems(db).map((i) => i.invoiceId), ["OLD"]);
  assert.equal(jobs.listJobs(db)[0]!.note, "NEW: not more than 30 days overdue (15 days)");
});

test("pausing a client who is not on the books is refused", async () => {
  const db = fresh();
  const job = jobs.createJob(db, "chase, but leave Sharmaa until Monday");
  await planJob(db, job, model(["pause_client", { client: "Sharmaa", until: "2027-01-04" }]));
  assert.equal(d.getInvoice(db, "OLD")!.pausedUntil ?? "", "");
});

test("one call can decide many invoices, so a long list fits in a few turns", async () => {
  const db = fresh();
  const job = jobs.createJob(db, "chase everyone");
  await planJob(db, job, model(["add_to_plan", { invoiceId: "OLD, NEW", action: "reminder" }]));
  assert.deepEqual(jobs.listItems(db).map((i) => i.invoiceId), ["OLD", "NEW"]);
});

test("an overdue invoice the model never decided is reported, not dropped silently", async () => {
  const db = fresh();
  const job = jobs.createJob(db, "chase everyone");
  await planJob(db, job, model(["add_to_plan", { invoiceId: "OLD", action: "reminder" }]));
  assert.equal(jobs.listJobs(db)[0]!.note, "NEW: the AI did not decide, so it was not chased");
});

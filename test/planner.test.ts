import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as d from "../src/db.ts";
import * as jobs from "../src/jobs.ts";
import { planJob } from "../src/planner.ts";
import { toolModel } from "./fake.ts";

const today = "2026-12-30";
const fresh = () => {
  const db = d.openDb(join(mkdtempSync(join(tmpdir(), "receipts-")), "r.db"));
  d.addInvoice(db, { id: "INV-1", client: "Sharma", amountPaise: 8_000_000, dueDate: "2026-12-01" });
  d.addInvoice(db, { id: "INV-2", client: "Khan", amountPaise: 8_000_000, dueDate: "2026-12-01" });
  d.addInvoice(db, { id: "INV-3", client: "Das", amountPaise: 100_000, dueDate: "2027-02-01" });
  return db;
};
const model = (...calls: [string, Record<string, string>][]) =>
  ({ today, providerFromModel: () => toolModel(() => calls.map(([name, args]) => ({ name, arguments: args }))) });
const add = (invoiceId: string) => ["add_to_plan", { invoiceId, action: "reminder" }] as [string, Record<string, string>];
const plan = async (db: d.Db, deps: ReturnType<typeof model>) => {
  const job = jobs.createJob(db, "chase");
  return { job, result: await planJob(db, job, deps) };
};

test("only overdue invoices can be planned, once each", async () => {
  const db = fresh();
  const { result } = await plan(db, model(add("INV-1"), add("INV-1"), add("INV-3"), add("NOPE")));
  assert.equal(result.added, 1);
  assert.deepEqual(jobs.listItems(db).map((i) => i.invoiceId), ["INV-1"]);
  assert.equal(jobs.listJobs(db)[0]!.status, "ready");
});

test("a pause is applied with the plan and removes that client", async () => {
  const db = fresh();
  await plan(db, model(add("INV-1"), ["pause_client", { client: "Sharma", until: "2027-01-04" }], add("INV-2")));
  assert.deepEqual(jobs.listItems(db).map((i) => i.invoiceId), ["INV-2"]);
  assert.equal(d.getInvoice(db, "INV-1")!.pausedUntil, "2027-01-04");
});

test("a refusal plans nothing and records why", async () => {
  const db = fresh();
  const { result } = await plan(db, model(add("INV-1"), ["cannot_do", { reason: "I can't send letters by post." }]));
  assert.equal(result.added, 0);
  assert.match(result.refused!, /post/);
  assert.equal(jobs.listItems(db).length, 0);
  assert.equal(jobs.listJobs(db)[0]!.status, "failed");
});

test("if the model dies mid-plan nothing is written, and planning again works", async () => {
  const db = fresh();
  const job = jobs.createJob(db, "chase");
  const dies = { today, providerFromModel: () => { let n = 0; return toolModel(() => { n++; throw new Error("killed"); }); } };
  await assert.rejects(planJob(db, job, dies));
  assert.equal(jobs.listItems(db).length, 0);
  assert.equal(jobs.listJobs(db)[0]!.status, "planning");
  assert.equal((await planJob(db, job, model(add("INV-2")))).added, 1);
});

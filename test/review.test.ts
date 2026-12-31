import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as d from "../src/db.ts";
import * as jobs from "../src/jobs.ts";
import { limitsIn } from "../src/limits.ts";
import { render, TEMPLATES, type TemplateId } from "../src/render.ts";
import { seed } from "../src/seed.ts";
import { startServer } from "../src/server.ts";

const open = () => d.openDb(join(mkdtempSync(join(tmpdir(), "receipts-review-")), "r.db"));
const why = (text: string, client: string, daysOverdue: number, rupees: number) =>
  limitsIn(text, ["Sharma", "Kapoor", "Khan"])({ client, daysOverdue, outstandingPaise: rupees * 100 });

test("a limit meant for one group does not drop the others", () => {
  for (const text of [
    "Send a final notice to anyone more than 60 days overdue, and a normal reminder to everyone else.",
    "Remind Khan, and also everyone more than 40 days overdue.",
    "Be firm with anyone over 45 days late and gentle with everyone else",
    "Remind everyone. Use a firm tone for amounts above 50000",
  ]) assert.equal(why(text, "Khan", 15, 12_000), "", text);
});

test("a client named alongside a limit is not dropped by it, and others still are", () => {
  const text = "Remind Khan and everyone more than 40 days overdue";
  assert.equal(why(text, "Khan", 15, 1), "");
  assert.equal(why(text, "Sharma", 15, 1), "not more than 40 days overdue (15 days)");
});

test("a plain limit still holds beside other wording", () => {
  for (const text of ["Remind everyone more than 30 days overdue, and skip the rest",
    "Send a firm reminder to anyone more than 30 days overdue",
    "Chase bills more than 30 days overdue. Also skip disputes.",
    "Chase Khan's bills over 30 days"])
    assert.equal(why(text, "Khan", 15, 1), "not more than 30 days overdue (15 days)", text);
});

test("a bill messaged today can be reviewed again but is never added without review", () => {
  const db = open();
  d.addInvoice(db, { id: "A", client: "Khan", amountPaise: 100, dueDate: "2026-12-01" });
  d.send(db, { key: "A:reminder:1", invoiceId: "A", body: "x", receipt: {} });
  assert.throws(() => jobs.addItem(db, jobs.createJob(db, "again"), "A", "reminder"), /already messaged/);
  const job = jobs.createJob(db, "again", true);
  jobs.addItem(db, job, "A", "reminder");
  const item = jobs.listItems(db).find((i) => i.jobId === job)!;
  assert.equal(item.note, "messaged today");
  assert.equal(item.round, 2);
});

test("a skipped bill does not turn into a written one when the run is repeated", async () => {
  const dir = mkdtempSync(join(tmpdir(), "receipts-skip-"));
  const db = d.openDb(join(dir, "r.db"));
  d.addInvoice(db, { id: "A", client: "Khan", amountPaise: 100, dueDate: "2026-12-01" });
  const job = jobs.createJob(db, "chase");
  jobs.addItem(db, job, "A", "reminder");
  jobs.markReady(db, job);
  d.markDisputed(db, "A");
  await jobs.runJob(db, job, join(dir, "journal"), { today: "2026-12-30" });
  assert.equal(jobs.listItems(db)[0]!.note, "disputed");
  // As after a crash between the journal step and marking the bill done.
  db.exec("UPDATE items SET status = 'todo', note = ''; UPDATE jobs SET status = 'ready'");
  await jobs.runJob(db, job, join(dir, "journal"), { today: "2026-12-30" });
  assert.equal(jobs.listItems(db)[0]!.note, "disputed");
});

test("sample bills are dated from today", () => {
  const db = open();
  seed(db, "2027-03-10");
  const late = d.listOverdue(db, "2027-03-10");
  assert.deepEqual(Object.fromEntries(late.map((i) => [i.client, i.daysOverdue])), { Kapoor: 86, Sharma: 50, Das: 40, Iyer: 29, Khan: 15 });
});

test("every number in every message comes from the records", () => {
  const facts = { client: "Khan", amountPaise: 1_234_500, invoice: "INV-7", dueDate: "2026-11-09",
    lines: [{ invoice: "INV-7", amountPaise: 1_234_500, dueDate: "2026-11-09" }] };
  for (const lang of ["en", "hinglish", "hi"]) for (const id of Object.keys(TEMPLATES) as TemplateId[]) {
    const body = render(id, facts, { lang }).body;
    for (const n of body.match(/\d[\d,]*/g) ?? []) assert.ok(["12,345", "7", "9", "2026", "1"].includes(n.replace(/,$/, "")), `${lang} ${id}: ${n}`);
  }
});

test("pages keep their security headers on API answers, and wrong codes do not lock out a right one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "receipts-signup-"));
  process.env.SIGNUP_CODE = "right-code";
  const s = await startServer(0, { dataDir: dir, workerScript: "test/server-worker.ts" });
  delete process.env.SIGNUP_CODE;
  try {
    const url = `http://127.0.0.1:${s.port}`;
    assert.equal((await fetch(`${url}/healthz`)).headers.get("x-frame-options"), "DENY");
    const signup = async (ip: string, code: string, email: string): Promise<any> => (await fetch(`${url}/signup`, {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify({ email, password: "a long password", business: "Studio", code }),
    })).json();
    for (let n = 0; n < 10; n++) assert.match((await signup("10.0.0.1", "wrong", `a${n}@example.com`)).error, /invite code/);
    assert.match((await signup("10.0.0.1", "wrong", "b@example.com")).error, /hourly limit/);
    assert.equal((await signup("10.0.0.2", "right-code", "meera@example.com")).ok, true);
  } finally { await s.close(); }
});

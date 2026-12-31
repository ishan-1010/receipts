import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { handleReply } from "../src/agents.ts";
import { readBill } from "../src/bill.ts";
import * as d from "../src/db.ts";
import * as jobs from "../src/jobs.ts";
import { planJob } from "../src/planner.ts";
import { render } from "../src/render.ts";
import { toolModel } from "./fake.ts";

const today = "2026-12-30";
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), "receipts-x-"));
  const db = d.openDb(join(dir, "r.db"));
  jobs.initJobs(db);
  const add = (id: string, client: string, rupees: number) => d.addInvoice(db, { id, client, amountPaise: rupees * 100, dueDate: "2026-11-01" });
  add("A-1", "Kapoor", 1000); add("A-2", "Kapoor", 2500); add("B-1", "Iyer", 400);
  return { db, journal: join(dir, "j.db") };
};
const sent = (db: any) => db.prepare("SELECT * FROM outbox ORDER BY rowid").all() as any[];
const planAll = { today, providerFromModel: () => toolModel((input) => input.includes("earlierMessages")
  ? [{ name: "choose_template", arguments: { template: "friendly_reminder" } }]
  : [{ name: "add_to_plan", arguments: { invoiceId: "A-1,A-2,B-1", action: "reminder" } }]) };
const run = async (db: d.Db, journal: string, review = false) => {
  const job = jobs.createJob(db, "chase overdue", review);
  await planJob(db, job, planAll);
  await jobs.tick(db, journal, planAll);
  return job;
};

test("a reviewed job writes nothing until approved, and leaves out what was unticked", async () => {
  const { db, journal } = fresh();
  const job = await run(db, journal, true);
  assert.equal(jobs.listJobs(db)[0]!.status, "review");
  assert.equal(sent(db).length, 0);
  jobs.approveJob(db, job, ["B-1"]);
  await jobs.tick(db, journal, planAll);
  assert.deepEqual(sent(db).map((m) => m.invoiceId), ["A-1"]);
  assert.equal(jobs.listJobs(db)[0]!.status, "done");
});

test("discarding a reviewed job leaves nothing behind", async () => {
  const { db, journal } = fresh();
  const job = await run(db, journal, true);
  jobs.approveJob(db, job, ["A-1", "A-2", "B-1"]);
  assert.equal(jobs.listJobs(db).length, 0);
  assert.equal(jobs.listItems(db).length, 0);
});

test("a client with several bills gets one message with the total", async () => {
  const { db, journal } = fresh();
  await run(db, journal);
  const [kapoor, iyer, ...rest] = sent(db);
  assert.equal(rest.length, 0);
  assert.match(kapoor.body, /₹3,500 is outstanding across 2 invoices: A-1 \(₹1,000, due 1 November 2026\); A-2 \(₹2,500/);
  assert.equal(iyer.invoiceId, "B-1");
  assert.deepEqual(jobs.listItems(db).map((i) => [i.status, i.note]), [["done", "sent"], ["done", "sent"], ["done", "sent"]]);
  assert.equal(d.sentFor(db, "A-2").length, 1, "the covered bill counts as messaged");
  assert.equal(d.listOverdue(db, today).find((i) => i.id === "A-2")!.remindersSent, 1);
  assert.throws(() => jobs.addItem(db, jobs.createJob(db, "again"), "A-2", "reminder"), /already messaged/);
});

test("a payment claim on a combined message stops chasing every bill in it", async () => {
  const { db, journal } = fresh();
  await run(db, journal);
  d.receiveReply(db, { id: "r1", invoiceId: "A-1", text: "paid it all" });
  await handleReply(db, d.nextReply(db)!, { today, providerFromModel: () => toolModel(() => [{ name: "record_reply", arguments: { intent: "paid_claim", promisedDate: "" } }]) });
  assert.deepEqual(d.listQueue(db).map((q) => [q.invoiceId, q.kind]), [["A-1", "mark_paid"], ["A-2", "mark_paid"]]);
});

test("a passed promise makes the next reminder firm, decided by code", async () => {
  const { db, journal } = fresh();
  d.receiveReply(db, { id: "p", invoiceId: "B-1", text: "will pay" });
  d.decideReply(db, "p", { intent: "promise", promisedDate: "2026-12-01" });
  d.finishReply(db, "p", "promise");
  await run(db, journal);
  const iyer = sent(db).find((m) => m.invoiceId === "B-1")!;
  assert.equal(JSON.parse(iyer.receipt).template, "firm_reminder");
  assert.equal(JSON.parse(iyer.receipt).why, "promise_passed");
});

test("messages can be Hindi or Hinglish and carry the UPI details, from records only", async () => {
  const facts = { client: "Kapoor", amountPaise: 350000, invoice: "A-1", dueDate: "2026-11-01" };
  assert.match(render("friendly_reminder", facts, { lang: "hi" }).body, /नमस्ते Kapoor.*A-1.*₹3,500.*नवंबर/);
  assert.match(render("friendly_reminder", facts, { lang: "hinglish" }).body, /Namaste Kapoor.*₹3,500.*baaki/);
  const { body } = render("friendly_reminder", facts, { upi: "meena@upi", payee: "Meena Tailors" });
  assert.match(body, /UPI ID meena@upi/);
  assert.match(body, /upi:\/\/pay\?pa=meena%40upi&pn=Meena%20Tailors&am=3500\.00&cu=INR&tn=A-1/);
  assert.doesNotMatch(render("promise_ack", facts, { upi: "meena@upi" }).body, /upi/);
  const { db, journal } = fresh();
  d.saveSettings(db, { language: "hinglish", upi: "meena@upi", payee: "Meena Tailors" });
  await run(db, journal);
  assert.match(sent(db)[0].body, /Namaste Kapoor.*A-1.*A-2.*meena@upi/s);
  assert.throws(() => d.saveSettings(db, { language: "fr", upi: "", payee: "" }), /language/);
  assert.throws(() => d.saveSettings(db, { language: "en", upi: "not an id", payee: "" }), /UPI/);
});

test("a bill photo only proposes fields, and bad values are dropped", async () => {
  const reply = (fields: object) => (async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(fields) }] } }] }))) as unknown as typeof fetch;
  const image = "data:image/jpeg;base64,aGVsbG8=";
  assert.deepEqual(await readBill(image, "key", reply({ invoiceNumber: "77", client: "Das", amountRupees: "12,500", dueDate: "2026-12-10" })),
    { id: "77", client: "Das", rupees: "12500", dueDate: "2026-12-10" });
  assert.deepEqual(await readBill(image, "key", reply({ invoiceNumber: "a<b", client: "x".repeat(200), amountRupees: "free", dueDate: "soon" })),
    { id: "", client: "", rupees: "", dueDate: "" });
  await assert.rejects(readBill("data:text/html;base64,AA==", "key", reply({})), /photo/);
  await assert.rejects(readBill(image, "", reply({})), /Gemini key/);
});

test("a first reminder asks the model nothing, so a long run does not burn the quota", async () => {
  const { db, journal } = fresh();
  const asked: string[] = [];
  const counting = { today, providerFromModel: () => toolModel((input) => { asked.push(input); return [{ name: "choose_template", arguments: { template: "firm_reminder" } }]; }) };
  const job = jobs.createJob(db, "chase");
  jobs.addItem(db, job, "B-1", "reminder");
  jobs.markReady(db, job);
  await jobs.tick(db, journal, counting);
  assert.equal(asked.length, 0);
  assert.equal(JSON.parse(sent(db)[0].receipt).why, "first");
  assert.equal(JSON.parse(sent(db)[0].receipt).template, "friendly_reminder");
});

const reads = (intent: string, onTone = () => {}) => ({ today, providerFromModel: () => toolModel((input) => {
  if (input.includes("earlierMessages")) { onTone(); return [{ name: "choose_template", arguments: { template: "friendly_reminder" } }]; }
  return [{ name: "record_reply", arguments: { intent, promisedDate: "" } }];
}) });

test("a payment claim waiting when the run reaches that bill is read first, and nothing is written for it", async () => {
  const { db, journal } = fresh();
  const job = jobs.createJob(db, "chase overdue");
  for (const id of ["B-1", "A-1"]) jobs.addItem(db, job, id, "reminder");
  jobs.markReady(db, job);
  d.receiveReply(db, { id: "r1", invoiceId: "A-1", text: "already paid" });
  await jobs.tick(db, journal, reads("paid_claim"));
  assert.deepEqual(sent(db).map((m) => m.key).sort(), ["A-1:reply:r1", "B-1:reminder:1"]);
  assert.match(jobs.listItems(db).find((i) => i.invoiceId === "A-1")!.note, /waiting/);
});

test("a reply that arrives while a message is being drafted holds that message", async () => {
  const { db, journal } = fresh();
  d.send(db, { key: "B-1:reminder:1", invoiceId: "B-1", body: "earlier", receipt: {} });
  const job = jobs.createJob(db, "chase overdue");
  db.prepare("INSERT INTO items (jobId, seq, invoiceId, action, round) VALUES (?, 1, 'B-1', 'reminder', 2)").run(job);
  jobs.markReady(db, job);
  await jobs.tick(db, journal, reads("paid_claim", () => { d.receiveReply(db, { id: "r2", invoiceId: "B-1", text: "already paid" }); }));
  assert.ok(!sent(db).some((m) => m.key === "B-1:reminder:2"));
  assert.equal(d.listQueue(db)[0]!.kind, "mark_paid");
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as d from "../src/db.ts";
import * as jobs from "../src/jobs.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "receipts-chaos-"));
  const db = d.openDb(join(dir, "r.db"));
  for (let n = 1; n <= 5; n++) d.addInvoice(db, { id: `INV-${n}`, client: `Client ${n}`, amountPaise: n * 100_000, dueDate: "2026-12-01" });
  const job = jobs.createJob(db, "chase everyone");
  for (const [n, action] of [[1, "reminder"], [2, "reminder"], [3, "firm_reminder"], [4, "final_notice"]] as const)
    jobs.addItem(db, job, `INV-${n}`, action);
  jobs.markReady(db, job);
  // Outside the run: a bill with an unread reply is not chased. The reply is read before the first item.
  d.receiveReply(db, { id: "r1", invoiceId: "INV-5", text: "give me a discount" });
  return { dir, db };
}
const run = (dir: string, crashAt?: number) =>
  spawnSync(process.execPath, ["--import", "tsx", "test/chaos-child.ts", dir], { env: { ...process.env, CRASH_AT: String(crashAt ?? "") }, encoding: "utf8" });
const state = (db: d.Db) => ({
  sent: [1, 2, 3, 4, 5].flatMap((n) => d.sentFor(db, `INV-${n}`).map((m) => `${m.key} ${m.body}`)).sort(),
  queue: d.listQueue(db).map((q) => `${q.invoiceId} ${q.kind}`).sort(),
  items: jobs.listItems(db).map((i) => `${i.invoiceId} ${i.status}`),
});

const base = setup();
const first = run(base.dir);
const total = Number(first.stdout.trim());
const baseline = state(base.db);

test("an uninterrupted run sends three reminders and one reply, and queues the rest", () => {
  assert.equal(first.status, 0, first.stderr);
  assert.equal(baseline.sent.length, 4);
  assert.deepEqual(baseline.queue, ["INV-4 final_notice", "INV-5 discount"]);
  assert.ok(baseline.items.every((i) => i.endsWith("done")), String(baseline.items));
  assert.ok(total >= 14, `checkpoints ${total}`);
});

test("killed at every checkpoint, the restarted worker ends in the same state", () => {
  for (let n = 1; n <= total; n++) {
    const s = setup();
    assert.equal(run(s.dir, n).signal, "SIGKILL", `checkpoint ${n}`);
    const second = run(s.dir);
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(state(s.db), baseline, `killed at checkpoint ${n}`);
  }
});

test("killed after the outbox commit but before the journal records it: one duplicate is blocked", () => {
  const s = setup();
  // checkpoints: three for the reply, then the first item's started, drafted, before_send, after_commit
  assert.equal(run(s.dir, 7).signal, "SIGKILL");
  assert.equal(d.sentFor(s.db, "INV-1").length, 1);
  run(s.dir);
  assert.equal(d.blockedAttempts(s.db), 1);
  assert.deepEqual(state(s.db), baseline);
});

test("a finished draft is not asked of the model again after a restart", () => {
  const s = setup();
  run(s.dir, 6); // before_send: the draft is journaled
  run(s.dir);
  const calls = (dir: string) => readFileSync(join(dir, "model-calls.log"), "utf8").length;
  assert.equal(calls(s.dir), calls(base.dir));
});

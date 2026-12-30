import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import * as d from "../src/db.ts";

const servers: ChildProcess[] = [];
after(() => servers.forEach((s) => s.kill("SIGKILL")));

function seeded(): string {
  const path = join(mkdtempSync(join(tmpdir(), "receipts-srv-")), "r.db");
  const db = d.openDb(path);
  for (let n = 1; n <= 4; n++) d.addInvoice(db, { id: `INV-${n}`, client: `Client ${n}`, amountPaise: 100_000, dueDate: "2026-12-01" });
  return path;
}
async function start(dbPath: string, itemDelay = 0) {
  const child = spawn(process.execPath, ["--import", "tsx", "test/server-child.ts"],
    { env: { ...process.env, RECEIPTS_DB: dbPath, ITEM_DELAY_MS: String(itemDelay) }, stdio: ["ignore", "pipe", "inherit"] });
  servers.push(child);
  const url = `http://127.0.0.1:${String((await once(child.stdout!, "data"))[0]).trim()}`;
  const get = async (): Promise<any> => (await fetch(`${url}/state`)).json();
  const post = async (path: string, body: object): Promise<any> =>
    (await fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  const until = async (ok: (s: any) => boolean) => {
    for (let n = 0; n < 200; n++) {
      const s = await get();
      if (ok(s)) return s;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail(`never happened: ${JSON.stringify(await get())}`);
  };
  return { child, url, get, post, until };
}
const jobDone = (s: any) => s.jobs[0]?.status === "done";

test("the KILL button replaces the worker and the job still completes", async () => {
  const s = await start(seeded(), 500);
  await s.post("/instruct", { text: "chase overdue" });
  const before = await s.until((x) => x.committedMessages >= 1);
  await s.post("/kill", {});
  const done = await s.until(jobDone);
  assert.equal(done.kills, 1);
  assert.equal(done.killLog.length, 1);
  assert.equal(done.killLog[0].jobId, done.jobs[0].id);
  assert.ok(done.killLog[0].done >= 1 && done.killLog[0].done < 4);
  assert.match(done.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.notEqual(done.workerPid, before.workerPid);
  assert.equal(done.committedMessages, 3);
});

test("killing the whole server leaves one worker at a time, and the job still completes", async () => {
  const dbPath = seeded();
  const first = await start(dbPath, 700);
  await first.post("/instruct", { text: "chase overdue" });
  const running = await first.until((x) => x.committedMessages >= 1 && x.lockPid);
  first.child.kill("SIGKILL");
  await once(first.child, "exit");
  const second = await start(dbPath, 700);
  const early = await second.get();
  assert.equal(early.lockPid, running.lockPid, "the orphan still holds the lock");
  assert.notEqual(early.workerPid, early.lockPid);
  const done = await second.until((x) => jobDone(x) && x.lockPid === x.workerPid);
  assert.equal(done.committedMessages, 3);
  assert.equal(done.duplicateAttemptsBlocked, 0);
});

test("approvals are safe to repeat and never move money", async () => {
  const s = await start(seeded());
  await s.post("/instruct", { text: "chase overdue" });
  await s.until(jobDone);
  await s.post("/reply", { id: "r1", invoiceId: "INV-1", text: "already paid" });
  const state = await s.until((x) => x.queue.length === 2);
  const notice = state.queue.find((q: any) => q.kind === "final_notice");
  const claim = state.queue.find((q: any) => q.kind === "mark_paid");
  assert.match((await s.post("/approve", { id: claim.id, approved: true })).error, /payment/);
  await s.post("/approve", { id: notice.id, approved: true });
  await s.post("/approve", { id: notice.id, approved: true });
  const after = await s.get();
  assert.equal(after.messages.filter((m: any) => m.key === "INV-4:final_notice:1").length, 1);
  assert.equal(after.invoices.find((i: any) => i.id === "INV-1").status, "open");
});

test("only the owner can put an invoice into dispute, and can resolve it", async () => {
  const dbPath = seeded();
  const db = d.openDb(dbPath);
  d.queueOwner(db, { sourceId: "r9", invoiceId: "INV-1", kind: "dispute", reason: "work incomplete" });
  const s = await start(dbPath);
  const status = async () => (await s.get()).invoices.find((i: any) => i.id === "INV-1").status;
  assert.equal(await status(), "open");
  await s.post("/approve", { id: (await s.get()).queue[0].id, approved: true });
  assert.equal(await status(), "disputed");
  await s.post("/resolve", { invoiceId: "INV-1" });
  assert.equal(await status(), "open");
});

test("a final notice is not sent once the invoice is paid", async () => {
  const s = await start(seeded());
  await s.post("/instruct", { text: "chase overdue" });
  const state = await s.until((x) => jobDone(x) && x.queue.length === 1);
  await s.post("/payment", { paymentId: "P1", invoiceId: "INV-4", rupees: "1000", paidOn: "2026-12-30" });
  const out = await s.post("/approve", { id: state.queue[0].id, approved: true });
  assert.match(out.note, /paid/);
  assert.ok(!(await s.get()).messages.some((m: any) => m.key.includes("final_notice")));
});

test("bad and cross-site requests are refused", async () => {
  const s = await start(seeded());
  const form = await fetch(`${s.url}/kill`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
  assert.equal(form.status, 415);
  assert.match((await s.post("/reply", { invoiceId: "NOPE", text: "x" })).error, /unknown invoice/);
  assert.match((await s.post("/payment", { paymentId: "P", invoiceId: "INV-1", rupees: "abc", paidOn: "2026-12-30" })).error, /rupees/);
  assert.match(await (await fetch(s.url)).text(), /Test mode/);
  assert.equal((await fetch(`${s.url}/?demo`)).status, 200);
  for (const [file, type] of [["/app.js", "javascript"], ["/app.css", "css"]]) {
    const res = await fetch(s.url + file);
    assert.equal(res.status, 200, file);
    assert.match(res.headers.get("content-type")!, new RegExp(type!));
  }
  assert.equal((await fetch(`${s.url}/..%2Fpackage.json`)).status, 404);
});

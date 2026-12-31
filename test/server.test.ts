import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import * as auth from "../src/auth.ts";
import * as d from "../src/db.ts";
import { startServer } from "../src/server.ts";
import { createServer } from "node:http";

const servers: ChildProcess[] = [];
after(() => servers.forEach((s) => s.kill("SIGKILL")));

const owner = { email: "owner@example.com", password: "a long password", business: "Studio One" };

/** A data folder with one signed-up business and four overdue invoices. */
async function seeded(): Promise<{ dir: string; db: d.Db }> {
  const dir = mkdtempSync(join(tmpdir(), "receipts-srv-"));
  const accounts = auth.openAccounts(dir);
  const { token } = await auth.signup(accounts, owner);
  const db = d.openDb(auth.businessDb(dir, auth.userFor(accounts, token)!.businessId));
  for (let n = 1; n <= 4; n++) d.addInvoice(db, { id: `INV-${n}`, client: `Client ${n}`, amountPaise: 100_000, dueDate: "2026-12-01" });
  return { dir, db };
}
async function start(dir: string, itemDelay = 0, env: Record<string, string> = {}, as = owner) {
  const child = spawn(process.execPath, ["--import", "tsx", "test/server-child.ts"],
    { env: { ...process.env, RESEND_API_KEY: "", ...env, RECEIPTS_DATA: dir, ITEM_DELAY_MS: String(itemDelay) }, stdio: ["ignore", "pipe", "inherit"] });
  servers.push(child);
  const url = `http://127.0.0.1:${String((await once(child.stdout!, "data"))[0]).trim()}`;
  const json = { "content-type": "application/json" };
  const login = await fetch(`${url}/login`, { method: "POST", headers: json, body: JSON.stringify(as) });
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  const get = async (): Promise<any> => (await fetch(`${url}/state`, { headers: { cookie } })).json();
  const post = async (path: string, body: object): Promise<any> =>
    (await fetch(url + path, { method: "POST", headers: { ...json, cookie }, body: JSON.stringify(body) })).json();
  const until = async (ok: (s: any) => boolean) => {
    for (let n = 0; n < 200; n++) {
      const s = await get();
      if (ok(s)) return s;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail(`never happened: ${JSON.stringify(await get())}`);
  };
  return { child, url, cookie, get, post, until };
}
const jobDone = (s: any) => s.jobs[0]?.status === "done";

test("the KILL button replaces the worker and the job still completes", async () => {
  const s = await start((await seeded()).dir, 500);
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
  const { dir } = await seeded();
  const first = await start(dir, 700);
  await first.post("/instruct", { text: "chase overdue" });
  const running = await first.until((x) => x.committedMessages >= 1 && x.lockPid);
  first.child.kill("SIGKILL");
  await once(first.child, "exit");
  const second = await start(dir, 700);
  const early = await second.get();
  assert.equal(early.lockPid, running.lockPid, "the orphan still holds the lock");
  assert.notEqual(early.workerPid, early.lockPid);
  const done = await second.until((x) => jobDone(x) && x.lockPid === x.workerPid);
  assert.equal(done.committedMessages, 3);
  assert.equal(done.duplicateAttemptsBlocked, 0);
});

test("approvals are safe to repeat and never move money", async () => {
  const s = await start((await seeded()).dir);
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
  const { dir, db } = await seeded();
  d.queueOwner(db, { sourceId: "r9", invoiceId: "INV-1", kind: "dispute", reason: "work incomplete" });
  const s = await start(dir);
  const status = async () => (await s.get()).invoices.find((i: any) => i.id === "INV-1").status;
  assert.equal(await status(), "open");
  await s.post("/approve", { id: (await s.get()).queue[0].id, approved: true });
  assert.equal(await status(), "disputed");
  await s.post("/resolve", { invoiceId: "INV-1" });
  assert.equal(await status(), "open");
});

test("a final notice is not sent once the invoice is paid", async () => {
  const s = await start((await seeded()).dir);
  await s.post("/instruct", { text: "chase overdue" });
  const state = await s.until((x) => jobDone(x) && x.queue.length === 1);
  await s.post("/payment", { paymentId: "P1", invoiceId: "INV-4", rupees: "1000", paidOn: "2026-12-30" });
  const out = await s.post("/approve", { id: state.queue[0].id, approved: true });
  assert.match(out.note, /paid/);
  assert.ok(!(await s.get()).messages.some((m: any) => m.key.includes("final_notice")));
});

test("bad and cross-site requests are refused", async () => {
  const s = await start((await seeded()).dir);
  const form = await fetch(`${s.url}/kill`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
  assert.equal(form.status, 415);
  assert.match((await s.post("/reply", { invoiceId: "NOPE", text: "x" })).error, /unknown invoice/);
  assert.match((await s.post("/payment", { paymentId: "P", invoiceId: "INV-1", rupees: "abc", paidOn: "2026-12-30" })).error, /rupees/);
  assert.match(await (await fetch(s.url)).text(), /<title>Receipts<\/title>/);
  assert.equal((await fetch(`${s.url}/?demo`)).status, 200);
  for (const [file, type] of [["/app.js", "javascript"], ["/app.css", "css"]]) {
    const res = await fetch(s.url + file);
    assert.equal(res.status, 200, file);
    assert.match(res.headers.get("content-type")!, new RegExp(type!));
  }
  assert.equal((await fetch(`${s.url}/..%2Fpackage.json`)).status, 404);
});

test("nothing is readable or writable without signing in", async () => {
  const s = await start((await seeded()).dir);
  assert.equal((await fetch(`${s.url}/state`)).status, 401);
  const anon = await fetch(`${s.url}/payment`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(anon.status, 401);
  const foreign = await fetch(`${s.url}/kill`, { method: "POST", headers: { "content-type": "application/json", cookie: s.cookie, origin: "https://elsewhere.test" }, body: "{}" });
  assert.equal(foreign.status, 403);
  const page = await fetch(s.url);
  assert.match(page.headers.get("content-security-policy")!, /default-src 'self'/);
  assert.equal((await fetch(`${s.url}/healthz`)).status, 200);
  await s.post("/logout", {});
  assert.equal((await fetch(`${s.url}/state`, { headers: { cookie: s.cookie } })).status, 401);
});

test("one business never sees another's invoices", async () => {
  const { dir } = await seeded();
  const s = await start(dir, 0, { SIGNUP_CODE: "letmein" });
  const res = await fetch(`${s.url}/signup`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "two@example.com", password: "another long one", business: "Studio Two", code: "letmein" }) });
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  assert.match(res.headers.get("set-cookie")!, /HttpOnly; SameSite=Lax/);
  const state: any = await (await fetch(`${s.url}/state`, { headers: { cookie } })).json();
  assert.equal(state.invoices.length, 0);
  assert.equal(state.business.name, "Studio Two");
  assert.equal((await s.get()).invoices.length, 4);
});

test("with email connected, the worker delivers follow-ups through the provider", async () => {
  const got: any[] = [];
  const provider = createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    got.push(JSON.parse(text));
    res.writeHead(200, { "content-type": "application/json" }).end('{"id":"x"}');
  });
  await new Promise<void>((done) => provider.listen(0, "127.0.0.1", done));
  const { dir } = await seeded();
  const s = await start(dir, 0, { RESEND_API_KEY: "test", EMAIL_FROM: "bills@example.com",
    RESEND_URL: `http://127.0.0.1:${(provider.address() as any).port}` });
  await s.post("/contact", { invoiceId: "INV-1", email: "client1@example.com", phone: "" });
  await s.post("/instruct", { text: "chase overdue" });
  const state = await s.until((x) => jobDone(x) && x.messages.length === 3 && x.messages.every((m: any) => m.delivery));
  assert.equal(state.emailOn, true);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].to, ["client1@example.com"]);
  assert.equal(state.messages.find((m: any) => m.invoiceId === "INV-1").delivery.status, "sent");
  provider.close();
});

test("a new invoice can be added by hand, and sample data only goes into an empty ledger", async () => {
  const s = await start((await seeded()).dir);
  await s.post("/invoice", { id: "N1", client: "New Co", rupees: "250", dueDate: "2026-12-05", email: "", phone: "9876543210" });
  assert.equal((await s.get()).invoices.find((i: any) => i.id === "N1").phone, "919876543210");
  assert.match((await s.post("/sample", {})).error, /empty/);
});

test("it refuses to be exposed without an invite code and https", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "receipts-open-"));
  await assert.rejects(startServer(0, { dataDir, host: "0.0.0.0" }), /SIGNUP_CODE/);
  process.env.PUBLIC_URL = "https://receipts.example.com"; // behind a proxy on the same machine
  try { await assert.rejects(startServer(0, { dataDir }), /SIGNUP_CODE/); }
  finally { delete process.env.PUBLIC_URL; }
});

test("a running job can be stopped halfway and continued without repeating a message", async () => {
  const s = await start((await seeded()).dir, 500);
  await s.post("/instruct", { text: "chase overdue" });
  await s.until((x) => x.committedMessages >= 1);
  await s.post("/stop", {});
  await new Promise((r) => setTimeout(r, 1800));
  const halted = await s.get();
  assert.equal(halted.jobs[0].status, "stopped");
  assert.ok(halted.committedMessages >= 1 && halted.committedMessages < 3);
  await s.post("/resume", {});
  const done = await s.until(jobDone);
  assert.equal(done.committedMessages, 3);
  assert.equal(done.duplicateAttemptsBlocked, 0);
});

test("a job stopped while planning sends nothing until continued", async () => {
  const s = await start((await seeded()).dir, 500);
  await s.post("/instruct", { text: "chase overdue" });
  await s.post("/stop", {});
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await s.get()).committedMessages, 0);
  assert.equal((await s.get()).jobs[0].status, "stopped");
  await s.post("/resume", {});
  assert.equal((await s.until(jobDone)).committedMessages, 3);
});

test("an owner can add a teammate over the web and the teammate sees the same ledger", async () => {
  const s = await start((await seeded()).dir);
  await s.post("/team/add", { email: "helper@example.com", password: "temporary pass 1" });
  assert.equal((await s.get()).team.length, 2);
  const res = await fetch(`${s.url}/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "helper@example.com", password: "temporary pass 1" }) });
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  const seen: any = await (await fetch(`${s.url}/state`, { headers: { cookie } })).json();
  assert.equal(seen.invoices.length, 4);
  assert.equal(seen.business.role, "member");
});

test("a teammate cannot decide a dispute or final notice, or change where clients pay", async () => {
  const { dir, db } = await seeded();
  const boss = await start(dir);
  const mate = { email: "helper@example.com", password: "temporary pass 1" };
  await boss.post("/team/add", mate);
  const s = await start(dir, 0, {}, mate as typeof owner);
  for (const [n, kind] of [[1, "dispute"], [2, "final_notice"], [3, "discount"]] as const)
    d.queueOwner(db, { sourceId: `q${n}`, invoiceId: `INV-${n}`, kind, reason: "x" });
  const [dispute, notice, discount] = d.listQueue(db);
  for (const q of [dispute!, notice!]) for (const approved of [true, false])
    assert.match((await s.post("/approve", { id: q.id, approved })).error, /only the owner/);
  assert.match((await s.post("/settings", { language: "en", upi: "mate@bank" })).error, /only the owner/);
  d.markDisputed(db, "INV-4");
  assert.match((await s.post("/resolve", { invoiceId: "INV-4" })).error, /only the owner/);
  assert.equal(d.getInvoice(db, "INV-1")!.status, "open");
  assert.equal(d.getInvoice(db, "INV-4")!.status, "disputed");
  assert.equal(d.settings(db).upi, "");
  assert.equal(d.sentFor(db, "INV-2").length, 0);
  assert.ok(d.listQueue(db).every((q) => q.state === "pending"));
  // Everyday work stays open to a teammate, and the owner can still decide.
  assert.equal((await s.post("/approve", { id: discount!.id, approved: false })).state, "dismissed");
  assert.equal((await boss.post("/approve", { id: dispute!.id, approved: true })).state, "fulfilled");
});

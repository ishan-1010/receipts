import { randomUUID } from "node:crypto";
import {
  planOmegaDurableTaskRecovery, runOmegaDurableTaskEpoch, SqliteOmegaDurableTaskJournalStore,
} from "@future-agi/omega-core";
import { chooseTone, handleReply, today, type Deps } from "./agents.ts";
import { checkpoint } from "./checkpoint.ts";
import * as d from "./db.ts";
import { render, type Facts, type Line, type TemplateId } from "./render.ts";
import { mark } from "./tracing.ts";

export type Action = "reminder" | "firm_reminder" | "final_notice";
export type Job = { id: string; instruction: string; status: "planning" | "review" | "ready" | "stopped" | "done" | "failed"; note: string; review: number };
export type Item = { jobId: string; seq: number; invoiceId: string; action: Action; round: number; status: "todo" | "done" | "failed"; note: string };

const all = <T>(db: d.Db, sql: string, ...a: (string | number)[]) => db.prepare(sql).all(...a).map((r) => ({ ...r }) as T);

export function initJobs(db: d.Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, instruction TEXT NOT NULL, status TEXT NOT NULL, note TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS items (jobId TEXT NOT NULL, seq INTEGER NOT NULL, invoiceId TEXT NOT NULL, action TEXT NOT NULL,
      round INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'todo', note TEXT NOT NULL DEFAULT '', PRIMARY KEY (jobId, seq), UNIQUE (jobId, invoiceId));`);
  if (!db.prepare("PRAGMA table_info(jobs)").all().some((c) => c.name === "review")) db.exec("ALTER TABLE jobs ADD COLUMN review INTEGER NOT NULL DEFAULT 0");
}
/** With review, the plan waits for the owner before anything is written. */
export function createJob(db: d.Db, instruction: string, review = false): string {
  initJobs(db);
  const id = randomUUID();
  db.prepare("INSERT INTO jobs (id, instruction, status, review) VALUES (?, ?, 'planning', ?)").run(id, instruction, review ? 1 : 0);
  return id;
}
export const listJobs = (db: d.Db): Job[] => { initJobs(db); return all<Job>(db, "SELECT * FROM jobs ORDER BY rowid"); };
export const listItems = (db: d.Db): Item[] => { initJobs(db); return all<Item>(db, "SELECT * FROM items ORDER BY rowid"); };

export function addItem(db: d.Db, jobId: string, invoiceId: string, action: Action): void {
  if (!["reminder", "firm_reminder", "final_notice"].includes(action)) throw new Error(`unknown action ${action}`);
  if (!d.getInvoice(db, invoiceId)) throw new Error(`unknown invoice ${invoiceId}`);
  const sent = d.sentFor(db, invoiceId);
  const recent = sent.some((m) => !m.key.includes(":reply:") && Date.now() - Date.parse(m.sentAt) < 86_400_000);
  // With a review the owner sees it, unticked, and decides. Without one it is never repeated in a day.
  if (recent && !all<Job>(db, "SELECT * FROM jobs WHERE id = ?", jobId)[0]?.review) throw new Error(`${invoiceId} was already messaged in the last 24 hours`);
  const round = sent.filter((m) => m.key.startsWith(`${invoiceId}:${action}:`)).length + 1;
  const seq = all<{ n: number }>(db, "SELECT COUNT(*) + 1 AS n FROM items WHERE jobId = ?", jobId)[0]!.n;
  db.prepare("INSERT INTO items (jobId, seq, invoiceId, action, round, note) VALUES (?, ?, ?, ?, ?, ?)").run(jobId, seq, invoiceId, action, round, recent ? "messaged today" : "");
}
export const markReady = (db: d.Db, jobId: string): void => {
  db.prepare("UPDATE jobs SET status = CASE WHEN review THEN 'review' ELSE 'ready' END WHERE id = ? AND status = 'planning'").run(jobId);
};
/** The owner checked the plan: drop what they unticked and write the rest. Dropping everything discards it. */
export function approveJob(db: d.Db, jobId: string, leaveOut: string[]): void {
  if (statusOf(db, jobId) !== "review") throw new Error("that plan is no longer waiting for you");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const id of leaveOut) db.prepare("DELETE FROM items WHERE jobId = ? AND invoiceId = ?").run(jobId, id);
    if (db.prepare("SELECT 1 FROM items WHERE jobId = ?").get(jobId)) db.prepare("UPDATE jobs SET status = 'ready', review = 0 WHERE id = ?").run(jobId);
    else db.prepare("DELETE FROM jobs WHERE id = ?").run(jobId);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
export const finishJob = (db: d.Db, jobId: string, status: "done" | "failed", note = ""): void => {
  db.prepare("UPDATE jobs SET status = ?, note = ? WHERE id = ?").run(status, note, jobId);
};

/** Stops after the message being written. What is already written stays. */
export const stopJob = (db: d.Db): void => {
  db.prepare("UPDATE jobs SET status = 'stopped' WHERE status IN ('planning', 'ready')").run();
};
/** Continues a stopped job. One stopped before it had a plan is planned again. */
export const resumeJob = (db: d.Db): void => {
  db.prepare(`UPDATE jobs SET status = CASE WHEN NOT EXISTS (SELECT 1 FROM items WHERE jobId = jobs.id) THEN 'planning' WHEN review THEN 'review' ELSE 'ready' END
    WHERE status = 'stopped' AND rowid = (SELECT MAX(rowid) FROM jobs)`).run();
};
const statusOf = (db: d.Db, jobId: string) => all<Job>(db, "SELECT * FROM jobs WHERE id = ?", jobId)[0]?.status;

/** Why this invoice must not be chased right now, or "" if it may be. Checked again just before sending. */
export function blockedReason(db: d.Db, inv: d.Invoice, day: string): string {
  if (d.outstandingPaise(db, inv.id) <= 0) return "already paid";
  if (inv.status !== "open") return inv.status;
  if (inv.pausedUntil && inv.pausedUntil >= day) return `paused until ${inv.pausedUntil}`;
  if (d.listQueue(db).some((q) => q.invoiceId === inv.id && q.state === "pending" && q.kind !== "final_notice"))
    return "waiting for your review of a reply";
  if (d.unreadReply(db, inv.id)) return "waiting to read a reply";
  return "";
}
export const facts = (db: d.Db, inv: d.Invoice): Facts =>
  ({ client: inv.client, amountPaise: d.outstandingPaise(db, inv.id), invoice: inv.id, dueDate: inv.dueDate });

type Draft = { skip: string } | { body: string; receipt: Facts & { template: TemplateId; why?: string } };

export const style = (db: d.Db) => {
  const s = d.settings(db);
  return { lang: s.language, upi: s.upi, payee: s.payee };
};

/** This invoice and the same client's other bills waiting in this run, so the client gets one message. */
function together(db: d.Db, item: Item, inv: d.Invoice, day: string): d.Invoice[] {
  const others = listItems(db).filter((i) => i.jobId === item.jobId && i.seq !== item.seq && i.status === "todo" && i.action !== "final_notice")
    .map((i) => d.getInvoice(db, i.invoiceId)!)
    .filter((o) => o.client.toLowerCase() === inv.client.toLowerCase() && !blockedReason(db, o, day));
  return [inv, ...others];
}

async function write(db: d.Db, item: Item, inv: d.Invoice, deps: Deps): Promise<Draft> {
  const day = today(deps);
  const group = together(db, item, inv, day);
  const passed = d.brokenPromise(db, inv.client, day);
  const firm = passed || listItems(db).some((i) => i.jobId === item.jobId && i.action === "firm_reminder" && group.some((g) => g.id === i.invoiceId));
  const history = d.sentFor(db, inv.id);
  // With no earlier message there is nothing to weigh, so no model call is spent.
  const first = !firm && !history.length;
  const tone = firm ? "firm_reminder" : first ? "friendly_reminder" : await chooseTone(inv, history, deps);
  const why = passed ? { why: "promise_passed" } : first ? { why: "first" } : {};
  if (group.length === 1) {
    const m = render(tone, facts(db, inv), style(db));
    return { body: m.body, receipt: { ...m.receipt, ...why } };
  }
  const lines: Line[] = group.map((g) => ({ invoice: g.id, amountPaise: d.outstandingPaise(db, g.id), dueDate: g.dueDate }));
  const total = lines.reduce((sum, l) => sum + l.amountPaise, 0);
  const m = render(tone === "firm_reminder" ? "firm_statement" : "statement", { ...facts(db, inv), amountPaise: total, lines }, style(db));
  return { body: m.body, receipt: { ...m.receipt, ...why } };
}

async function runItem(db: d.Db, item: Item, journal: SqliteOmegaDurableTaskJournalStore, deps: Deps): Promise<string> {
  const inv = d.getInvoice(db, item.invoiceId)!;
  if (item.action === "final_notice") {
    // Never written until the owner approves it.
    d.queueOwner(db, { sourceId: `final:${item.jobId}:${item.seq}`, invoiceId: inv.id, kind: "final_notice", reason: "final notice needs approval" });
    return "waiting for owner";
  }
  const task = { taskId: `job-${item.jobId}-item-${item.seq}`, epochId: "attempt-1", journal };
  // Safe to take over: the worker lock proves the process that started these steps is gone.
  const recovery = await planOmegaDurableTaskRecovery({ ...task, expectedStepIds: ["draft", "send"], staleAfterMs: 0 });
  let note = "sent";
  const receipt = await runOmegaDurableTaskEpoch({
    ...task,
    takeOverStepIds: recovery.unsafeStartedStepIds,
    steps: [
      {
        stepId: "draft", stepKind: "activity",
        handler: async () => {
          checkpoint("started");
          const skip = blockedReason(db, inv, today(deps));
          const draft: Draft = skip ? { skip } : await write(db, item, inv, deps);
          checkpoint("drafted");
          return { result: draft };
        },
      },
      {
        stepId: "send", stepKind: "activity",
        handler: ({ priorResults }) => {
          const draft = priorResults.draft as Draft;
          const now = d.getInvoice(db, inv.id)!;
          const covered = "skip" in draft ? [] : (draft.receipt.lines ?? []).map((l) => d.getInvoice(db, l.invoice)!);
          const skip = "skip" in draft ? draft.skip : [now, ...covered].map((i) => blockedReason(db, i, today(deps))).find(Boolean) ?? "";
          if (skip || "skip" in draft) return { result: (note = skip) };
          checkpoint("before_send");
          const key = `${inv.id}:${item.action}:${item.round}`;
          const result = d.send(db, { key, invoiceId: inv.id, body: draft.body, receipt: { ...draft.receipt, jobId: item.jobId, item: item.seq } });
          mark("outbox.send", { key, result, "output.value": draft.body });
          checkpoint("after_commit");
          return { result: (note = "sent") };
        },
      },
    ],
  });
  if (receipt.status !== "succeeded") throw new Error(`step failed for ${inv.id}`);
  // A step finished before a crash is not run again, so the outbox says whether anything was written.
  if (note === "sent" && !db.prepare("SELECT 1 FROM outbox WHERE key = ?").get(`${inv.id}:${item.action}:${item.round}`))
    note = blockedReason(db, inv, today(deps)) || "not written";
  return note;
}

export async function runJob(db: d.Db, jobId: string, journalPath: string, deps: Deps = {}): Promise<void> {
  const journal = await SqliteOmegaDurableTaskJournalStore.open(journalPath);
  const delay = Number(process.env.ITEM_DELAY_MS ?? 0);
  const waiting = () => listItems(db).filter((i) => i.jobId === jobId && i.status === "todo");
  for (let item = waiting()[0]; item; item = waiting()[0]) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    // A client may answer while the run is going, so what they said is read before the next message.
    await readReplies(db, deps);
    if (statusOf(db, jobId) === "stopped") return;
    let status = "done", note = "";
    try { note = await runItem(db, item, journal, deps); }
    catch (e) { status = "failed"; note = (e as Error).message; }
    checkpoint("before_item_done");
    // The other bills in a combined message are finished with it, in one step so a crash cannot split them.
    const row = note === "sent" ? db.prepare("SELECT receipt FROM outbox WHERE key = ?").get(`${item.invoiceId}:${item.action}:${item.round}`) : undefined;
    const covered: Line[] = row ? JSON.parse(String(row.receipt)).lines ?? [] : [];
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE items SET status = ?, note = ? WHERE jobId = ? AND seq = ?").run(status, note, jobId, item.seq);
    for (const line of covered) db.prepare("UPDATE items SET status = 'done', note = 'sent' WHERE jobId = ? AND invoiceId = ? AND status = 'todo'").run(jobId, line.invoice);
    db.exec("COMMIT");
  }
  checkpoint("before_job_done");
  if (statusOf(db, jobId) !== "stopped") finishJob(db, jobId, "done");
}

/** One pass over all pending work. Everything it needs is on disk, so it can be run again after any crash. */
export async function tick(db: d.Db, journalPath: string, deps: Deps = {}): Promise<void> {
  for (const job of listJobs(db).filter((j) => j.status === "ready")) await runJob(db, job.id, journalPath, deps);
  await readReplies(db, deps);
}

async function readReplies(db: d.Db, deps: Deps): Promise<void> {
  for (let reply = d.nextReply(db); reply; reply = d.nextReply(db)) {
    d.finishReply(db, reply.id, await handleReply(db, reply, deps));
    checkpoint("reply_done");
  }
}

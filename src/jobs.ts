import { randomUUID } from "node:crypto";
import {
  planOmegaDurableTaskRecovery, runOmegaDurableTaskEpoch, SqliteOmegaDurableTaskJournalStore,
} from "@future-agi/omega-core";
import { chooseTone, handleReply, today, type Deps } from "./agents.ts";
import { checkpoint } from "./checkpoint.ts";
import * as d from "./db.ts";
import { render, type Facts, type TemplateId } from "./render.ts";
import { mark } from "./tracing.ts";

export type Action = "reminder" | "firm_reminder" | "final_notice";
export type Job = { id: string; instruction: string; status: "planning" | "ready" | "stopped" | "done" | "failed"; note: string };
export type Item = { jobId: string; seq: number; invoiceId: string; action: Action; round: number; status: "todo" | "done" | "failed"; note: string };

const all = <T>(db: d.Db, sql: string, ...a: (string | number)[]) => db.prepare(sql).all(...a).map((r) => ({ ...r }) as T);

export function initJobs(db: d.Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, instruction TEXT NOT NULL, status TEXT NOT NULL, note TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS items (jobId TEXT NOT NULL, seq INTEGER NOT NULL, invoiceId TEXT NOT NULL, action TEXT NOT NULL,
      round INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'todo', note TEXT NOT NULL DEFAULT '', PRIMARY KEY (jobId, seq), UNIQUE (jobId, invoiceId));`);
}
export function createJob(db: d.Db, instruction: string): string {
  initJobs(db);
  const id = randomUUID();
  db.prepare("INSERT INTO jobs (id, instruction, status) VALUES (?, ?, 'planning')").run(id, instruction);
  return id;
}
export const listJobs = (db: d.Db): Job[] => { initJobs(db); return all<Job>(db, "SELECT * FROM jobs ORDER BY rowid"); };
export const listItems = (db: d.Db): Item[] => { initJobs(db); return all<Item>(db, "SELECT * FROM items ORDER BY rowid"); };

export function addItem(db: d.Db, jobId: string, invoiceId: string, action: Action): void {
  if (!["reminder", "firm_reminder", "final_notice"].includes(action)) throw new Error(`unknown action ${action}`);
  if (!d.getInvoice(db, invoiceId)) throw new Error(`unknown invoice ${invoiceId}`);
  const sent = d.sentFor(db, invoiceId);
  const recent = sent.some((m) => !m.key.includes(":reply:") && Date.now() - Date.parse(m.sentAt) < 86_400_000);
  if (recent) throw new Error(`${invoiceId} was already messaged in the last 24 hours`);
  const round = sent.filter((m) => m.key.startsWith(`${invoiceId}:${action}:`)).length + 1;
  const seq = all<{ n: number }>(db, "SELECT COUNT(*) + 1 AS n FROM items WHERE jobId = ?", jobId)[0]!.n;
  db.prepare("INSERT INTO items (jobId, seq, invoiceId, action, round) VALUES (?, ?, ?, ?, ?)").run(jobId, seq, invoiceId, action, round);
}
export const markReady = (db: d.Db, jobId: string): void => {
  db.prepare("UPDATE jobs SET status = 'ready' WHERE id = ? AND status = 'planning'").run(jobId);
};
export const finishJob = (db: d.Db, jobId: string, status: "done" | "failed", note = ""): void => {
  db.prepare("UPDATE jobs SET status = ?, note = ? WHERE id = ?").run(status, note, jobId);
};

/** Stops after the message being written. What is already written stays. */
export const stopJob = (db: d.Db): void => {
  db.prepare("UPDATE jobs SET status = 'stopped' WHERE status IN ('planning', 'ready')").run();
};
/** Continues a stopped job. One stopped before it had a plan is planned again. */
export const resumeJob = (db: d.Db): void => {
  db.prepare(`UPDATE jobs SET status = CASE WHEN EXISTS (SELECT 1 FROM items WHERE jobId = jobs.id) THEN 'ready' ELSE 'planning' END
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
  return "";
}
export const facts = (db: d.Db, inv: d.Invoice): Facts =>
  ({ client: inv.client, amountPaise: d.outstandingPaise(db, inv.id), invoice: inv.id, dueDate: inv.dueDate });

type Draft = { skip: string } | { body: string; receipt: Facts & { template: TemplateId } };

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
          const template = skip ? undefined : item.action === "firm_reminder" ? "firm_reminder" : await chooseTone(inv, d.sentFor(db, inv.id), deps);
          const draft: Draft = template ? render(template, facts(db, inv)) : { skip };
          checkpoint("drafted");
          return { result: draft };
        },
      },
      {
        stepId: "send", stepKind: "activity",
        handler: ({ priorResults }) => {
          const draft = priorResults.draft as Draft;
          const now = d.getInvoice(db, inv.id)!;
          const skip = "skip" in draft ? draft.skip : blockedReason(db, now, today(deps));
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
  return note;
}

export async function runJob(db: d.Db, jobId: string, journalPath: string, deps: Deps = {}): Promise<void> {
  const journal = await SqliteOmegaDurableTaskJournalStore.open(journalPath);
  const delay = Number(process.env.ITEM_DELAY_MS ?? 0);
  for (const item of listItems(db).filter((i) => i.jobId === jobId && i.status === "todo")) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (statusOf(db, jobId) === "stopped") return;
    let status = "done", note = "";
    try { note = await runItem(db, item, journal, deps); }
    catch (e) { status = "failed"; note = (e as Error).message; }
    checkpoint("before_item_done");
    db.prepare("UPDATE items SET status = ?, note = ? WHERE jobId = ? AND seq = ?").run(status, note, jobId, item.seq);
  }
  checkpoint("before_job_done");
  if (statusOf(db, jobId) !== "stopped") finishJob(db, jobId, "done");
}

/** One pass over all pending work. Everything it needs is on disk, so it can be run again after any crash. */
export async function tick(db: d.Db, journalPath: string, deps: Deps = {}): Promise<void> {
  for (const job of listJobs(db).filter((j) => j.status === "ready")) await runJob(db, job.id, journalPath, deps);
  for (let reply = d.nextReply(db); reply; reply = d.nextReply(db)) {
    d.finishReply(db, reply.id, await handleReply(db, reply, deps));
    checkpoint("reply_done");
  }
}

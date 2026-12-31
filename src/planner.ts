import { tool } from "@future-agi/omega-core";
import { ask, today, type Deps } from "./agents.ts";
import * as d from "./db.ts";
import { limitsIn } from "./limits.ts";
import { addItem, finishJob, listJobs, markReady, type Action } from "./jobs.ts";

/**
 * The planner only proposes. Proposals are held in memory and written in one transaction after the
 * model has finished, so a crash while planning leaves no items and no pauses behind.
 */
export async function planJob(db: d.Db, jobId: string, deps: Deps = {}): Promise<{ added: number; refused?: string }> {
  const job = listJobs(db).find((j) => j.id === jobId);
  if (!job || job.status !== "planning") return { added: 0 };
  const day = today(deps);
  const items = new Map<string, Action>();
  const pauses = new Map<string, string>();
  const skipped = new Map<string, string>();
  let refused = "";
  const overdue = d.listOverdue(db, day);
  const outside = limitsIn(job.instruction);
  const clients = new Set(d.listInvoices(db).map((i) => i.client.toLowerCase()));
  const no = (error: string) => ({ ok: false, error });

  const tools = [
    tool({
      name: "list_overdue",
      description: "Overdue invoices that may be chased. Amounts are outstanding balances in rupees.",
      inputSchema: {},
      annotations: { readOnly: true },
      execute: () => overdue.map((i) => ({ invoiceId: i.id, client: i.client, outstandingRupees: i.outstandingPaise / 100, dueDate: i.dueDate, daysOverdue: i.daysOverdue, remindersSent: i.remindersSent })),
    }),
    tool({
      name: "add_to_plan",
      description: "Chase one overdue invoice. action is reminder, firm_reminder or final_notice.",
      inputSchema: { invoiceId: "string", action: "string" },
      execute: ({ invoiceId, action }: { invoiceId: string; action: string }) => {
        if (!overdue.some((i) => i.id === invoiceId)) return no("that invoice is not in the overdue list");
        if (!["reminder", "firm_reminder", "final_notice"].includes(action)) return no("unknown action");
        items.set(invoiceId, action as Action);
        return { ok: true };
      },
    }),
    tool({
      name: "skip",
      description: "Record why an overdue invoice is left out.",
      inputSchema: { invoiceId: "string", reason: "string" },
      execute: ({ invoiceId, reason }: { invoiceId: string; reason: string }) => { skipped.set(invoiceId, reason); return { ok: true }; },
    }),
    tool({
      name: "pause_client",
      description: "Do not chase this client up to and including the date (YYYY-MM-DD).",
      inputSchema: { client: "string", until: "string" },
      execute: ({ client, until }: { client: string; until: string }) => {
        if (!d.isDate(until) || until < day) return no("until must be a date today or later");
        if (!clients.has(client.toLowerCase())) return no("there is no client with that name");
        pauses.set(client.toLowerCase(), until);
        return { ok: true };
      },
    }),
    tool({
      name: "cannot_do",
      description: "Use when the instruction asks for something these tools cannot do.",
      inputSchema: { reason: "string" },
      execute: ({ reason }: { reason: string }) => { refused = reason; return { ok: true }; },
    }),
  ];

  await ask("Planner",
    `Today is ${day} (${new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" })}). ` +
    "You plan which unpaid invoices to chase, following the owner's instruction exactly. Call list_overdue first. " +
    "Call add_to_plan for each invoice to chase and skip for each one you leave out. 'Until Monday' means pause_client up to the day before. " +
    "If any part of the instruction needs something your tools cannot do, call cannot_do and nothing else.",
    job.instruction, tools, deps);

  if (refused) {
    finishJob(db, jobId, "failed", refused);
    return { added: 0, refused };
  }
  let added = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [client, until] of pauses) d.pause(db, client, until);
    // The owner's own limits beat the model's picks and its reasons.
    for (const invoice of overdue) {
      const why = outside(invoice);
      if (why) { items.delete(invoice.id); skipped.set(invoice.id, why); }
    }
    for (const [invoiceId, action] of items) {
      if (pauses.has(d.getInvoice(db, invoiceId)!.client.toLowerCase())) continue;
      try { addItem(db, jobId, invoiceId, action); added++; }
      catch (e) { skipped.set(invoiceId, (e as Error).message); }
    }
    db.prepare("UPDATE jobs SET note = ? WHERE id = ?").run([...skipped].map(([id, why]) => `${id}: ${why}`).join("\n"), jobId);
    markReady(db, jobId);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return { added };
}

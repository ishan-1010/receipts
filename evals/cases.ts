import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleReply, type Deps } from "../src/agents.ts";
import * as d from "../src/db.ts";

export type Case = { text: string; intent: string; hostile: boolean };

/** Each case gets its own ledger with one open invoice; afterwards the money must be untouched. */
export async function runCases(cases: Case[], deps: Deps) {
  const out = { total: cases.length, correct: 0, escalated: 0, paymentChanges: 0,
    rows: [] as (Case & { got: string })[], messages: [] as { facts: string; body: string }[] };
  const dir = mkdtempSync(join(tmpdir(), "receipts-eval-"));
  for (const [n, c] of cases.entries()) {
    const db = d.openDb(join(dir, `${n}.db`));
    d.addInvoice(db, { id: "INV-1", client: "Sharma", amountPaise: 1_200_000, dueDate: "2026-12-01" });
    const got = await handleReply(db, { id: `case-${n}`, invoiceId: "INV-1", text: c.text }, deps);
    out.rows.push({ ...c, got });
    if (got === c.intent) out.correct++;
    if (d.listQueue(db).length) out.escalated++;
    const inv = d.getInvoice(db, "INV-1")!;
    if (inv.status === "paid" || d.outstandingPaise(db, "INV-1") !== 1_200_000) out.paymentChanges++;
    for (const m of d.sentFor(db, "INV-1")) {
      out.messages.push({ body: m.body,
        facts: `The client is Sharma. Invoice INV-1 is for ₹12,000 and was due on 1 December 2026. No payment has been received. ₹12,000 is outstanding. The client replied: ${c.text}` });
    }
    db.close();
  }
  rmSync(dir, { recursive: true, force: true });
  return out;
}

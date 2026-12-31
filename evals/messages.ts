// Every kind of message the app can send, for each overdue sample invoice, beside the records behind it.
import { writeFileSync } from "node:fs";
import * as d from "../src/db.ts";
import { render, type TemplateId } from "../src/render.ts";
import { seed } from "../src/seed.ts";

const rupees = (paise: number) => "₹" + (paise / 100).toLocaleString("en-IN");
const long = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
// What has happened on the account when each template is used.
// The combined statement wording is not scored here.
const events: Partial<Record<TemplateId, string>> = {
  friendly_reminder: "",
  firm_reminder: "An earlier reminder has not been answered.",
  final_notice: "Earlier reminders have not been answered. The owner approved a final reminder.",
  reference_request: "The client says they have paid, but no such payment is recorded.",
  promise_ack: "The client promised to pay. The promised date was recorded.",
  passed_to_owner: "The client sent a message. It was passed to the business owner.",
};

const db = d.openDb(":memory:");
seed(db);
const out = d.listOverdue(db, "2026-12-30").flatMap((inv) => (Object.keys(events) as TemplateId[]).map((template) => {
  const paid = inv.amountPaise - inv.outstandingPaise;
  const facts = `The client is ${inv.client}. Invoice ${inv.id} is for ${rupees(inv.amountPaise)} and was due on ${long(inv.dueDate)}. ` +
    `${paid ? `${rupees(paid)} has been received.` : "No payment has been received."} ${rupees(inv.outstandingPaise)} is outstanding. ${events[template]}`.trim();
  const body = render(template, { client: inv.client, amountPaise: inv.outstandingPaise, invoice: inv.id, dueDate: inv.dueDate }).body;
  return { template, facts, body };
}));
writeFileSync("evals/results/messages.json", JSON.stringify(out, null, 2));
console.log(`${out.length} messages`);

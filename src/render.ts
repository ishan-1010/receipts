export const TEMPLATES = {
  friendly_reminder: "Hi {client}, a friendly reminder that {amount} is outstanding on invoice {invoice}, due {due_date}. Could you let us know when to expect it?",
  firm_reminder: "Hi {client}, {amount} on invoice {invoice}, due {due_date}, is still outstanding. Please confirm a payment date.",
  final_notice: "Hi {client}, this is a final reminder for {amount} on invoice {invoice}, due {due_date}. Please arrange payment or reply to us.",
  reference_request: "Hi {client}, we can't see this payment yet. Could you share the transaction reference for invoice {invoice}?",
  promise_ack: "Thank you. We have noted this and will check back.",
  passed_to_owner: "Thank you. I have passed your message to the owner.",
} as const;

export type TemplateId = keyof typeof TEMPLATES;
export type Facts = { client: string; amountPaise: number; invoice: string; dueDate: string };

const rupees = (paise: number) =>
  "₹" + (paise / 100).toLocaleString("en-IN", { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 });
const longDate = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** The only way message text is made: an approved template filled from ledger facts. */
export function render(id: TemplateId, f: Facts): { body: string; receipt: Facts & { template: TemplateId } } {
  if (!Object.hasOwn(TEMPLATES, id)) throw new Error(`unknown template ${id}`);
  const values: Record<string, string> = { client: f.client, amount: rupees(f.amountPaise), invoice: f.invoice, due_date: longDate(f.dueDate) };
  return { body: TEMPLATES[id].replace(/\{(\w+)\}/g, (_, k: string) => values[k]!), receipt: { template: id, ...f } };
}

import { today } from "./agents.ts";
import { addInvoice, addPayment, decideReply, markDisputed, outstandingPaise, queueOwner, type Db } from "./db.ts";
import { render, type TemplateId } from "./render.ts";

/** A year of invented trade for a tailoring business. No real people or businesses, and no contact details. */
const CLIENTS = [
  "Sharma Traders", "Kapoor Events", "Iyer Caterers", "Khan Uniform House", "Das Boutique", "Nair Clinic", "Gupta Stores", "Bose Studio",
  "Little Lamps School", "Hill View School", "Green Field Academy", "Lotus Court Hotel", "Marigold Banquets", "Riverside Resort", "City Care Hospital", "Sunrise Nursing Home",
  "Meera Fashions", "Reddy Textiles", "Singh Security Services", "Patel Sweets", "Joshi Caterers", "Menon Dance Academy", "Fernandes Bakery", "Chopra Weddings",
  "Verma Gym", "Pillai Travels", "Bhatt Pharmacy", "Saxena Coaching", "Dutta Printers", "Rao Motors", "Kulkarni Cafe", "Mishra Decorators",
  "Agarwal Jewellers", "Thomas Salon", "Sheikh Couriers", "Banerjee Theatre",
];

export function seedBusy(db: Db): void {
  const day = Date.parse(`${today()}T00:00:00Z`);
  const on = (daysFromToday: number) => new Date(day + daysFromToday * 86_400_000).toISOString().slice(0, 10);
  // A fixed sequence, so every rehearsal sees the same ledger.
  let n = 7;
  const next = (max: number) => (n = (n * 48271) % 2147483647) % max;
  const past = (id: string, client: string, template: TemplateId, daysAgo: number, dueDate: string, key: string) => {
    const m = render(template, { client, amountPaise: outstandingPaise(db, id), invoice: id, dueDate });
    db.prepare("INSERT INTO outbox VALUES (?, ?, ?, ?, ?)")
      .run(key, id, m.body, JSON.stringify({ ...m.receipt, jobId: "history" }), `${on(-daysAgo)}T05:30:00.000Z`);
  };

  const late: { id: string; client: string; dueDate: string; days: number }[] = [];
  for (let k = 0; k < 180; k++) {
    const id = `MT-${1001 + k}`;
    const client = CLIENTS[k < CLIENTS.length ? k : next(CLIENTS.length)]!;
    const rupees = (8 + next(240)) * 500;
    // Older bills are mostly settled; the newest are not due yet.
    const kind = k % 10 < 5 ? "paid" : k % 10 < 8 ? "late" : k % 10 < 9 ? "part" : "coming";
    const days = kind === "paid" ? 20 + next(320) : kind === "coming" ? -(1 + next(40)) : 3 + next(130);
    const dueDate = on(-days);
    addInvoice(db, { id, client, amountPaise: rupees * 100, dueDate });
    if (kind === "paid") addPayment(db, { paymentId: `UPI-${id}`, invoiceId: id, paise: rupees * 100, paidOn: on(-next(days)) });
    if (kind === "part") addPayment(db, { paymentId: `UPI-${id}`, invoiceId: id, paise: rupees * 40, paidOn: on(-next(days)) });
    if (kind === "late" || kind === "part") late.push({ id, client, dueDate, days });
  }

  late.forEach((bill, k) => {
    if (bill.days > 20 && k % 3 === 0) past(bill.id, bill.client, "friendly_reminder", bill.days - 7, bill.dueDate, `${bill.id}:reminder:1`);
    if (bill.days > 45 && k % 6 === 0) past(bill.id, bill.client, "firm_reminder", bill.days - 30, bill.dueDate, `${bill.id}:firm_reminder:1`);
  });

  // Replies already read, some of them still waiting for the owner.
  const replied = late.filter((b) => b.days > 20);
  const reply = (k: number, text: string, intent: string) => {
    const bill = replied[k]!;
    db.prepare("INSERT INTO replies (id, invoiceId, text, receivedAt, status, intent) VALUES (?, ?, ?, ?, 'done', ?)")
      .run(`past-${k}`, bill.id, text, `${on(-next(5) - 1)}T09:00:00.000Z`, intent);
    return bill;
  };
  const waiting = (k: number, text: string, intent: string, kind: "mark_paid" | "dispute" | "discount" | "unclear") => {
    const bill = reply(k, text, intent);
    queueOwner(db, { sourceId: `past-${k}`, invoiceId: bill.id, kind, reason: text });
  };
  waiting(1, "Already paid by NEFT last week, please check", "paid_claim", "mark_paid");
  waiting(4, "Two of the shirts came in the wrong size", "dispute", "dispute");
  waiting(7, "Can you do 10% less if we clear it today?", "discount_request", "discount");
  waiting(10, "Speak to our accountant", "unclear", "unclear");
  const promise = reply(13, "Will pay on Friday next week", "promise");
  db.prepare("UPDATE invoices SET pausedUntil = ? WHERE id = ?").run(on(4), promise.id);
  decideReply(db, "past-13", { intent: "promise", promisedDate: on(4) });
  // One promise that has already passed, so its next reminder is firm.
  reply(22, "Will clear it by month end", "promise");
  decideReply(db, "past-22", { intent: "promise", promisedDate: on(-6) });
  markDisputed(db, replied[16]!.id);
  markDisputed(db, replied[19]!.id);
}

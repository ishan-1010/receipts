import { today } from "./agents.ts";
import { addInvoice, addPayment, markDisputed, type Db } from "./db.ts";

/** Invented sample data, dated from today so it reads the same on any day. No real people or businesses. */
export function seed(db: Db, day = today()): void {
  const ago = (days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
  const inv = (id: string, client: string, rupees: number, dueDate: string) =>
    addInvoice(db, { id, client, amountPaise: rupees * 100, dueDate });
  inv("INV-101", "Sharma", 85000, ago(50));
  inv("INV-102", "Kapoor", 120000, ago(86));
  inv("INV-103", "Iyer", 64000, ago(29));
  inv("INV-104", "Khan", 12000, ago(15));
  inv("INV-105", "Das", 30000, ago(40));
  inv("INV-106", "Nair", 18000, ago(35));
  inv("INV-107", "Gupta", 45000, ago(55));
  inv("INV-108", "Bose", 52000, ago(-21));
  addPayment(db, { paymentId: "SEED-1", invoiceId: "INV-105", paise: 1000000, paidOn: ago(28) });
  addPayment(db, { paymentId: "SEED-2", invoiceId: "INV-106", paise: 1800000, paidOn: ago(27) });
  markDisputed(db, "INV-107");
}

import { addInvoice, addPayment, markDisputed, openDb, type Db } from "./db.ts";

/** Invented sample data. No real people or businesses. */
export function seed(db: Db): void {
  const inv = (id: string, client: string, rupees: number, dueDate: string) =>
    addInvoice(db, { id, client, amountPaise: rupees * 100, dueDate });
  inv("INV-101", "Sharma", 85000, "2026-11-10");
  inv("INV-102", "Kapoor", 120000, "2026-10-05");
  inv("INV-103", "Iyer", 64000, "2026-12-01");
  inv("INV-104", "Khan", 12000, "2026-12-15");
  inv("INV-105", "Das", 30000, "2026-11-20");
  inv("INV-106", "Nair", 18000, "2026-11-25");
  inv("INV-107", "Gupta", 45000, "2026-11-05");
  inv("INV-108", "Bose", 52000, "2027-01-20");
  addPayment(db, { paymentId: "SEED-1", invoiceId: "INV-105", paise: 1000000, paidOn: "2026-12-02" });
  addPayment(db, { paymentId: "SEED-2", invoiceId: "INV-106", paise: 1800000, paidOn: "2026-12-03" });
  markDisputed(db, "INV-107");
}

if (import.meta.main) seed(openDb(process.env.RECEIPTS_DB ?? "data/receipts.db"));

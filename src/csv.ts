import { addInvoice, type Db } from "./db.ts";

const HEADERS = ["invoice_id,client,amount,due_date", "invoice_id,client,amount,due_date,email,phone"];

/** One CSV line into fields; handles quoted fields and doubled quotes. Multi-line fields are not supported. */
const fields = (line: string): string[] =>
  [...line.matchAll(/(?:^|,)("(?:[^"]|"")*"|[^,]*)/g)].map((m) =>
    m[1]!.startsWith('"') ? m[1]!.slice(1, -1).replaceAll('""', '"') : m[1]!.trim());

export const toPaise = (rupees: string): number => {
  if (!/^\d+(\.\d{1,2})?$/.test(rupees)) throw new Error("amount must be a positive number of rupees");
  return Math.round(Number(rupees) * 100);
};

export function importCsv(db: Db, text: string): { added: number; rejected: { line: number; reason: string }[] } {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const header = lines[0]?.trim() ?? "";
  if (!HEADERS.includes(header)) throw new Error(`first line must be the header: ${HEADERS[1]} (email and phone may be left out)`);
  const columns = header.split(",").length;
  let added = 0;
  const rejected: { line: number; reason: string }[] = [];
  lines.slice(1).forEach((line, n) => {
    if (!line.trim()) return;
    try {
      const f = fields(line);
      if (f.length !== columns) throw new Error(`expected ${columns} columns`);
      const [id, client, amount, dueDate, email, phone] = f as [string, string, string, string, string?, string?];
      addInvoice(db, { id, client, amountPaise: toPaise(amount), dueDate, email, phone });
      added++;
    } catch (e) {
      rejected.push({ line: n + 2, reason: (e as Error).message });
    }
  });
  return { added, rejected };
}

import { addInvoice, type Db } from "./db.ts";

const HEADER = "invoice_id,client,amount,due_date";

/** One CSV line into fields; handles quoted fields and doubled quotes. Multi-line fields are not supported. */
const fields = (line: string): string[] =>
  [...line.matchAll(/(?:^|,)("(?:[^"]|"")*"|[^,]*)/g)].map((m) =>
    m[1]!.startsWith('"') ? m[1]!.slice(1, -1).replaceAll('""', '"') : m[1]!.trim());

export function importCsv(db: Db, text: string): { added: number; rejected: { line: number; reason: string }[] } {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== HEADER) throw new Error(`first line must be the header: ${HEADER}`);
  let added = 0;
  const rejected: { line: number; reason: string }[] = [];
  lines.slice(1).forEach((line, n) => {
    if (!line.trim()) return;
    try {
      const f = fields(line);
      if (f.length !== 4) throw new Error("expected 4 columns");
      const [id, client, amount, dueDate] = f as [string, string, string, string];
      if (!/^\d+(\.\d{1,2})?$/.test(amount)) throw new Error("amount must be a positive number of rupees");
      addInvoice(db, { id, client, amountPaise: Math.round(Number(amount) * 100), dueDate });
      added++;
    } catch (e) {
      rejected.push({ line: n + 2, reason: (e as Error).message });
    }
  });
  return { added, rejected };
}

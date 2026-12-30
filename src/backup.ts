import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** A consistent copy of every database, safe to take while the app is running. */
export function backup(dataDir: string): string {
  const to = join(dataDir, "backups", new Date().toISOString().replaceAll(":", "-"));
  mkdirSync(join(to, "businesses"), { recursive: true });
  const names = ["accounts.db", ...readdirSync(join(dataDir, "businesses")).filter((n) => n.endsWith(".db")).map((n) => join("businesses", n))];
  for (const name of names) {
    const db = new DatabaseSync(join(dataDir, name));
    db.prepare("VACUUM INTO ?").run(join(to, name));
    db.close();
  }
  return to;
}

if (import.meta.main) console.log(`Backed up to ${backup(process.env.RECEIPTS_DATA || "data")}`);

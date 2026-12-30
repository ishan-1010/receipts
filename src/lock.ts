import { DatabaseSync } from "node:sqlite";

/**
 * A real mutex held by the worker itself: an open exclusive SQLite transaction. The operating
 * system releases it when the process dies, however it dies. Returns null if another process has it.
 */
export function acquireLock(path: string): DatabaseSync | null {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    return db;
  } catch {
    db.close();
    return null;
  }
}

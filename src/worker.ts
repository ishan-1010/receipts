import { existsSync } from "node:fs";
import type { Deps } from "./agents.ts";
import { openDb, type Db } from "./db.ts";
import { finishJob, initJobs, listJobs, tick } from "./jobs.ts";
import { acquireLock } from "./lock.ts";
import { planJob } from "./planner.ts";
import { startTracing } from "./tracing.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function plan(db: Db, deps: Deps) {
  for (const job of listJobs(db).filter((j) => j.status === "planning")) {
    // A kill leaves the job in "planning" and it is planned again; a model error is reported instead of retried.
    try { await planJob(db, job.id, deps); }
    catch (e) { finishJob(db, job.id, "failed", `planning failed: ${(e as Error).message}`); }
  }
}

export async function runWorker(dbPath: string, deps: Deps = {}): Promise<void> {
  // If the server dies, finish the current pass, then leave so the next server's worker can take over.
  let orphaned = false;
  process.on("disconnect", () => { orphaned = true; });
  let lock = acquireLock(`${dbPath}.lock`);
  while (!lock) {
    if (orphaned) process.exit(0);
    await sleep(200);
    lock = acquireLock(`${dbPath}.lock`);
  }
  await startTracing();
  const db = openDb(dbPath);
  initJobs(db);
  db.exec("CREATE TABLE IF NOT EXISTS holder (one INTEGER PRIMARY KEY, pid INTEGER NOT NULL)");
  db.prepare("INSERT OR REPLACE INTO holder VALUES (1, ?)").run(process.pid);
  for (;;) {
    try {
      await plan(db, deps);
      await tick(db, `${dbPath}.journal`, deps);
    } catch (e) {
      console.error(e);
    }
    if (orphaned) break;
    await sleep(300);
  }
  lock.close();
  process.exit(0);
}

if (import.meta.main) {
  if (existsSync(".env")) process.loadEnvFile(".env");
  await runWorker(process.env.RECEIPTS_DB || "data/receipts.db");
}

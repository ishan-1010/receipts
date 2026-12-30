import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Deps } from "./agents.ts";
import { businessDb, openAccounts, userOfBusiness } from "./auth.ts";
import { openDb, type Db } from "./db.ts";
import { finishJob, initJobs, listJobs, tick } from "./jobs.ts";
import { acquireLock } from "./lock.ts";
import { deliver, mailConfig, type Business } from "./mail.ts";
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

// If the server dies, finish the current pass, then leave so the next server's worker can take over.
let orphaned = false;

async function serve(dbPath: string, business: Business, deps: Deps) {
  let lock = acquireLock(`${dbPath}.lock`);
  while (!lock) {
    if (orphaned) return;
    await sleep(200);
    lock = acquireLock(`${dbPath}.lock`);
  }
  const db = openDb(dbPath);
  initJobs(db);
  db.exec("CREATE TABLE IF NOT EXISTS holder (one INTEGER PRIMARY KEY, pid INTEGER NOT NULL)");
  db.prepare("INSERT OR REPLACE INTO holder VALUES (1, ?)").run(process.pid);
  while (!orphaned) {
    try {
      await plan(db, deps);
      await tick(db, `${dbPath}.journal`, deps);
      const cfg = mailConfig();
      if (cfg) await deliver(db, business, cfg);
    } catch (e) {
      console.error(e);
    }
    await sleep(300);
  }
  lock.close();
}

/** One process works for every business. Each has its own loop, so a slow one does not hold up the rest. */
export async function runWorker(dataDir: string, deps: Deps = {}): Promise<void> {
  process.on("disconnect", () => { orphaned = true; });
  await startTracing();
  const accounts = openAccounts(dataDir);
  const running = new Map<string, Promise<void>>();
  while (!orphaned) {
    for (const file of readdirSync(join(dataDir, "businesses"))) {
      const id = /^([0-9a-f-]{36})\.db$/.exec(file)?.[1];
      const user = id && !running.has(id) ? userOfBusiness(accounts, id) : undefined;
      if (user) running.set(user.businessId, serve(businessDb(dataDir, user.businessId), { id: user.businessId, name: user.businessName, email: user.email }, deps));
    }
    await sleep(300);
  }
  await Promise.all(running.values());
  process.exit(0);
}

if (import.meta.main) {
  if (existsSync(".env")) process.loadEnvFile(".env");
  await runWorker(process.env.RECEIPTS_DATA || "data", {});
}

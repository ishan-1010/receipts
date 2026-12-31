import { existsSync, rmSync } from "node:fs";
import * as auth from "./auth.ts";
import { openDb } from "./db.ts";
import { seed } from "./seed.ts";
import { startServer } from "./server.ts";

/** Sign-in for the local presentation copy only. It holds invented data and listens on this machine. */
export const STAGE_LOGIN = { email: "meena@demo.example", password: "stage-demo-pass", business: "Meena Tailors" };

/** Wipes the presentation copy and fills it with the sample ledger, so each rehearsal starts the same. */
export async function prepareStage(dir: string): Promise<void> {
  rmSync(dir, { recursive: true, force: true });
  const accounts = auth.openAccounts(dir);
  const { token } = await auth.signup(accounts, STAGE_LOGIN);
  seed(openDb(auth.businessDb(dir, auth.userFor(accounts, token)!.businessId)));
  accounts.close();
}

if (import.meta.main) {
  if (existsSync(".env")) process.loadEnvFile(".env");
  // Slow enough to press Stop while an audience is watching.
  process.env.ITEM_DELAY_MS ??= "3000";
  await prepareStage("data/stage");
  const s = await startServer(4399, { dataDir: "data/stage", host: "127.0.0.1", demo: true });
  console.log(`Stage ready: http://127.0.0.1:${s.port}/?demo\nSign in: ${STAGE_LOGIN.email} / ${STAGE_LOGIN.password}`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { void s.close().then(() => process.exit(0)); });
}

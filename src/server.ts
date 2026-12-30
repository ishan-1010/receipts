import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { today } from "./agents.ts";
import { importCsv } from "./csv.ts";
import * as d from "./db.ts";
import { blockedReason, createJob, facts, initJobs, listItems, listJobs } from "./jobs.ts";
import { render } from "./render.ts";

// The only files served. Anything else is not found.
const FILES: Record<string, [string, string]> = {
  "/": ["public/index.html", "text/html"],
  "/app.css": ["public/app.css", "text/css"],
  "/app.js": ["public/app.js", "text/javascript"],
};

const all = (db: d.Db, sql: string) => db.prepare(sql).all().map((r) => ({ ...r }) as any);

async function body(req: IncomingMessage): Promise<any> {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 1_000_000) throw new Error("request too large");
  }
  return JSON.parse(text || "{}");
}

function approve(db: d.Db, id: number, approved: boolean) {
  const item = d.listQueue(db).find((q) => q.id === id);
  if (!item) throw new Error("unknown queue item");
  if (approved && item.kind === "mark_paid") throw new Error("record a payment instead; an approval cannot mark an invoice paid");
  if (approved && item.kind === "final_notice" && item.state === "pending") {
    const held = blockedReason(db, d.getInvoice(db, item.invoiceId)!, today());
    if (held.startsWith("waiting")) throw new Error(held);
  }
  const state = d.decide(db, id, approved ? "approved" : "dismissed");
  if (state !== "approved") return { state };
  if (item.kind === "dispute") d.markDisputed(db, item.invoiceId);
  if (item.kind === "final_notice") {
    const inv = d.getInvoice(db, item.invoiceId)!;
    const note = blockedReason(db, inv, today());
    if (note) return { state, note: `not sent: ${note}` };
    const [, jobId, seq] = item.sourceId.split(":");
    const round = listItems(db).find((i) => i.jobId === jobId && i.seq === Number(seq))!.round;
    const m = render("final_notice", facts(db, inv));
    d.send(db, { key: `${inv.id}:final_notice:${round}`, invoiceId: inv.id, body: m.body, receipt: { ...m.receipt, approvedQueueItem: id } });
  }
  d.fulfil(db, id);
  return { state: "fulfilled" };
}

const post: Record<string, (db: d.Db, b: any) => object> = {
  "/instruct": (db, b) => {
    if (!String(b.text ?? "").trim()) throw new Error("instruction is empty");
    return { jobId: createJob(db, String(b.text)) };
  },
  // Stored before we answer, so an accepted reply cannot be lost.
  "/reply": (db, b) => {
    if (!d.getInvoice(db, String(b.invoiceId))) throw new Error("unknown invoice");
    return { state: d.receiveReply(db, { id: String(b.id || randomUUID()), invoiceId: String(b.invoiceId), text: String(b.text ?? "") }) };
  },
  "/approve": (db, b) => approve(db, Number(b.id), b.approved === true),
  "/resolve": (db, b) => {
    if (!d.getInvoice(db, String(b.invoiceId))) throw new Error("unknown invoice");
    d.resolveDispute(db, String(b.invoiceId));
    return { state: "resolved" };
  },
  "/payment": (db, b) => {
    if (!/^\d+(\.\d{1,2})?$/.test(String(b.rupees))) throw new Error("rupees must be a positive number");
    return { state: d.addPayment(db, { paymentId: String(b.paymentId), invoiceId: String(b.invoiceId), paise: Math.round(Number(b.rupees) * 100), paidOn: String(b.paidOn) }) };
  },
  "/import": (db, b) => importCsv(db, String(b.csv ?? "")),
};

export async function startServer(port: number, opts: { dbPath?: string; workerScript?: string } = {}) {
  const dbPath = opts.dbPath ?? (process.env.RECEIPTS_DB || "data/receipts.db");
  const db = d.openDb(dbPath);
  initJobs(db);
  db.exec("CREATE TABLE IF NOT EXISTS holder (one INTEGER PRIMARY KEY, pid INTEGER NOT NULL)");

  let worker: ChildProcess;
  let closing = false;
  const killLog: { jobId: string | null; done: number }[] = [];
  const startWorker = () => {
    worker = spawn(process.execPath, ["--import", "tsx", opts.workerScript ?? "src/worker.ts"],
      { env: { ...process.env, RECEIPTS_DB: dbPath }, stdio: ["ignore", "inherit", "inherit", "ipc"] });
    worker.on("exit", () => { if (!closing) setTimeout(startWorker, 1000); });
  };

  const state = () => {
    const blocked = new Map(all(db, "SELECT key, COUNT(*) AS n FROM blocked GROUP BY key").map((r) => [r.key, r.n]));
    const messages = all(db, "SELECT * FROM outbox ORDER BY sentAt, key")
      .map((m) => ({ ...m, receipt: JSON.parse(m.receipt), blockedRetries: blocked.get(m.key) ?? 0 }));
    const payments = all(db, "SELECT * FROM payments");
    return {
      invoices: d.listInvoices(db).map((i) => ({ ...i, outstandingPaise: d.outstandingPaise(db, i.id), payments: payments.filter((p) => p.invoiceId === i.id) })),
      messages, queue: d.listQueue(db), items: listItems(db), jobs: listJobs(db),
      replies: all(db, "SELECT * FROM replies ORDER BY receivedAt"),
      workerPid: worker.pid, lockPid: all(db, "SELECT pid FROM holder")[0]?.pid ?? null, kills: killLog.length, killLog,
      today: today(),
      committedMessages: messages.length,
      duplicateAttemptsBlocked: d.blockedAttempts(db),
    };
  };

  const server = createServer(async (req, res) => {
    const reply = (code: number, data: object) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(data));
    try {
      const path = req.url!.split("?")[0]!;
      const file = req.method === "GET" && Object.hasOwn(FILES, path) ? FILES[path] : undefined;
      if (file) return void res.writeHead(200, { "content-type": `${file[1]}; charset=utf-8` }).end(readFileSync(file[0]));
      if (req.method === "GET" && req.url === "/state") return void reply(200, state());
      if (req.method !== "POST") return void reply(404, { error: "not found" });
      // A browser cannot send this content type to another site without permission, which blocks cross-site posts.
      if (!req.headers["content-type"]?.startsWith("application/json")) return void reply(415, { error: "send JSON" });
      if (req.url === "/kill") {
        // Remember how far the latest job had got, so the screen can show where the kill landed.
        const jobId = listJobs(db).at(-1)?.id ?? null;
        killLog.push({ jobId, done: listItems(db).filter((i) => i.jobId === jobId && i.status !== "todo").length });
        worker.kill("SIGKILL");
        return void reply(200, { kills: killLog.length });
      }
      const handler = Object.hasOwn(post, req.url!) ? post[req.url!] : undefined;
      if (!handler) return void reply(404, { error: "not found" });
      reply(200, handler(db, await body(req)));
    } catch (e) {
      reply(400, { error: (e as Error).message });
    }
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  startWorker();
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => { closing = true; worker.kill("SIGKILL"); server.close(); },
  };
}

if (import.meta.main) {
  if (existsSync(".env")) process.loadEnvFile(".env");
  process.env.ITEM_DELAY_MS ??= "1500";
  const s = await startServer(Number(process.env.PORT || 4321));
  console.log(`Receipts on http://127.0.0.1:${s.port}`);
}

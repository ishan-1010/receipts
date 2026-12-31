import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { today } from "./agents.ts";
import * as auth from "./auth.ts";
import { readBill } from "./bill.ts";
import { importCsv, toPaise } from "./csv.ts";
import * as d from "./db.ts";
import { approveJob, blockedReason, createJob, facts, initJobs, listItems, listJobs, resumeJob, stopJob, style } from "./jobs.ts";
import * as mail from "./mail.ts";
import { render } from "./render.ts";
import { seed } from "./seed.ts";
import { startTracing } from "./tracing.ts";

// The only files served. Anything else is not found.
const FILES: Record<string, [string, string]> = {
  "/": ["public/index.html", "text/html"],
  "/app.css": ["public/app.css", "text/css"],
  "/app.js": ["public/app.js", "text/javascript"],
};
const SECURITY = {
  "content-security-policy": "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};
const COOKIE = "receipts_session";
const LOOPBACK = ["127.0.0.1", "localhost", "::1"];

const all = (db: d.Db, sql: string) => db.prepare(sql).all().map((r) => ({ ...r }) as any);

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error("request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString() || "{}");
}

/** At most `max` calls per key in any hour. Protects the model bill from a runaway client. */
function limiter(max: number) {
  const seen = new Map<string, number[]>();
  const recent = (key: string) => (seen.get(key) ?? []).filter((t) => t > Date.now() - 3_600_000);
  const check = (key: string) => { if (recent(key).length >= max) throw new Error("hourly limit reached; try again later"); };
  const count = (key: string) => { seen.set(key, [...recent(key), Date.now()]); };
  return Object.assign((key: string) => { check(key); count(key); }, { check, count });
}

const text = (value: unknown, what: string, max: number) => {
  const s = String(value ?? "").trim();
  if (!s) throw new Error(`${what} is empty`);
  if (s.length > max) throw new Error(`${what} is longer than ${max} characters`);
  return s;
};
const invoiceId = (db: d.Db, value: unknown) => {
  if (!d.getInvoice(db, String(value))) throw new Error("unknown invoice");
  return String(value);
};

/** Teammates do the daily work; these decisions stay with the owner. */
function ownerOnly(user: auth.User, what: string) {
  if (user.role !== "owner") throw new Error(`only the owner can ${what}`);
}

function approve(db: d.Db, id: number, approved: boolean, user: auth.User) {
  const item = d.listQueue(db).find((q) => q.id === id);
  if (!item) throw new Error("unknown queue item");
  if (item.kind === "dispute" || item.kind === "final_notice") ownerOnly(user, "decide a dispute or a final notice");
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
    const m = render("final_notice", facts(db, inv), style(db));
    d.send(db, { key: `${inv.id}:final_notice:${round}`, invoiceId: inv.id, body: m.body, receipt: { ...m.receipt, approvedQueueItem: id } });
  }
  d.fulfil(db, id);
  return { state: "fulfilled" };
}

export type Options = { dataDir?: string; workerScript?: string; host?: string; demo?: boolean };

export async function startServer(port: number, opts: Options = {}) {
  const dataDir = opts.dataDir ?? (process.env.RECEIPTS_DATA || "data");
  const host = opts.host ?? (process.env.HOST || "127.0.0.1");
  const publicUrl = process.env.PUBLIC_URL ?? "";
  const signupCode = process.env.SIGNUP_CODE ?? "";
  const secure = publicUrl.startsWith("https://");
  // Reachable by others means strangers could claim the first account, and cookies could travel unencrypted.
  const exposed = !LOOPBACK.includes(host) || !!publicUrl;
  if (exposed && (!signupCode || !secure))
    throw new Error("to listen beyond this machine, set SIGNUP_CODE and an https PUBLIC_URL");
  const demo = opts.demo ?? (!exposed && process.env.ALLOW_DEMO !== "0");
  const headers = { ...SECURITY, ...(secure && { "strict-transport-security": "max-age=31536000" }) };

  // The bill photo is read in this process, not the worker, so it needs its own tracer.
  await startTracing();
  const accounts = auth.openAccounts(dataDir);
  const ledgers = new Map<string, d.Db>();
  const ledger = (businessId: string) => {
    let db = ledgers.get(businessId);
    if (!db) {
      db = d.openDb(auth.businessDb(dataDir, businessId));
      initJobs(db);
      db.exec("CREATE TABLE IF NOT EXISTS holder (one INTEGER PRIMARY KEY, pid INTEGER NOT NULL)");
      ledgers.set(businessId, db);
    }
    return db;
  };
  // Give every existing business its file, so the worker picks it up after a restart.
  for (const file of readdirSync(join(dataDir, "businesses"))) if (/^[0-9a-f-]{36}\.db$/.test(file)) ledger(file.slice(0, -3));

  let worker: ChildProcess;
  let closing = false;
  const killLog: { businessId: string; jobId: string | null; done: number }[] = [];
  const startWorker = () => {
    worker = spawn(process.execPath, ["--import", "tsx", opts.workerScript ?? "src/worker.ts"],
      { env: { ...process.env, RECEIPTS_DATA: dataDir }, stdio: ["ignore", "inherit", "inherit", "ipc"] });
    worker.on("exit", () => { if (!closing) setTimeout(startWorker, 1000); });
  };

  const state = (db: d.Db, user: auth.User) => {
    const blocked = new Map(all(db, "SELECT key, COUNT(*) AS n FROM blocked GROUP BY key").map((r) => [r.key, r.n]));
    const delivery = new Map(mail.deliveries(db).map((r) => [r.key, { channel: r.channel, status: r.status, detail: r.detail }]));
    const messages = all(db, "SELECT * FROM outbox ORDER BY sentAt, key")
      .map((m) => ({ ...m, receipt: JSON.parse(m.receipt), blockedRetries: blocked.get(m.key) ?? 0, delivery: delivery.get(m.key) ?? null }));
    const payments = all(db, "SELECT * FROM payments");
    const kills = killLog.filter((k) => k.businessId === user.businessId);
    return {
      business: { name: user.businessName, email: user.email, role: user.role }, team: auth.members(accounts, user.businessId), emailOn: !!mail.mailConfig(), demoAllowed: demo,
      invoices: d.listInvoices(db).map((i) => ({ ...i, outstandingPaise: d.outstandingPaise(db, i.id), payments: payments.filter((p) => p.invoiceId === i.id) })),
      messages, queue: d.listQueue(db), items: listItems(db), jobs: listJobs(db), settings: d.settings(db), promises: d.promises(db),
      replies: all(db, "SELECT * FROM replies ORDER BY receivedAt"),
      workerPid: worker.pid, lockPid: all(db, "SELECT pid FROM holder")[0]?.pid ?? null, kills: kills.length, killLog: kills,
      today: today(),
      committedMessages: messages.length,
      duplicateAttemptsBlocked: d.blockedAttempts(db),
    };
  };

  const modelCalls = limiter(Number(process.env.MODEL_CALLS_PER_HOUR || 60));
  // Wrong invite codes are counted per caller, so one person guessing cannot shut everyone else out.
  const wrongCodes = limiter(10);
  const signups = limiter(50);

  type Handler = (db: d.Db, b: any, user: auth.User) => object | Promise<object>;
  const post: Record<string, Handler> = {
    "/instruct": (db, b, user) => {
      const instruction = text(b.text, "instruction", 1000);
      modelCalls(user.businessId);
      return { jobId: createJob(db, instruction, b.review === true) };
    },
    "/write": (db, b) => {
      approveJob(db, String(b.jobId), Array.isArray(b.leaveOut) ? b.leaveOut.map(String) : []);
      return { state: "writing" };
    },
    "/settings": (db, b, user) => {
      ownerOnly(user, "change the message settings");
      d.saveSettings(db, { language: String(b.language ?? "en"), upi: String(b.upi ?? ""), payee: user.businessName });
      return { state: "saved" };
    },
    // Only proposes values; the owner adds the invoice themselves.
    "/read-bill": async (_db, b, user) => {
      modelCalls(user.businessId);
      return { bill: await readBill(String(b.image ?? "")) };
    },
    "/stop": (db) => (stopJob(db), { state: "stopped" }),
    "/resume": (db) => (resumeJob(db), { state: "resumed" }),
    // Stored before we answer, so an accepted reply cannot be lost.
    "/reply": (db, b, user) => {
      const id = invoiceId(db, b.invoiceId), reply = text(b.text, "reply", 2000);
      modelCalls(user.businessId);
      return { state: d.receiveReply(db, { id: String(b.id || randomUUID()), invoiceId: id, text: reply }) };
    },
    "/approve": (db, b, user) => approve(db, Number(b.id), b.approved === true, user),
    "/resolve": (db, b, user) => {
      ownerOnly(user, "resolve a dispute");
      d.resolveDispute(db, invoiceId(db, b.invoiceId));
      return { state: "resolved" };
    },
    "/payment": (db, b) => ({
      state: d.addPayment(db, { paymentId: text(b.paymentId, "transaction id", 100), invoiceId: invoiceId(db, b.invoiceId), paise: toPaise(String(b.rupees)), paidOn: String(b.paidOn) }),
    }),
    "/invoice": (db, b) => {
      d.addInvoice(db, { id: text(b.id, "invoice number", 40), client: text(b.client, "client name", 120), amountPaise: toPaise(String(b.rupees)), dueDate: String(b.dueDate), email: String(b.email ?? ""), phone: String(b.phone ?? "") });
      return { state: "added" };
    },
    "/contact": (db, b) => {
      d.setContact(db, String(b.invoiceId), { email: String(b.email ?? ""), phone: String(b.phone ?? "") });
      return { state: "saved" };
    },
    "/import": (db, b) => importCsv(db, String(b.csv ?? "")),
    "/sample": (db) => {
      if (d.listInvoices(db).length) throw new Error("sample data can only be added to an empty ledger");
      seed(db);
      return { state: "added" };
    },
    "/handoff": (db, b) => (mail.handoff(db, String(b.key), String(b.channel)), { state: "noted" }),
    "/email": (db, b) => {
      if (!mail.mailConfig()) throw new Error("email is not connected");
      mail.retry(db, String(b.key));
      return { state: "queued" };
    },
  };

  const cookie = (value: string, maxAge: number) =>
    `${COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  const tokenOf = (req: IncomingMessage) => new RegExp(`(?:^|; )${COOKIE}=([\\w-]+)`).exec(req.headers.cookie ?? "")?.[1] ?? "";

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const reply = (code: number, data: object, extra: Record<string, string> = {}) =>
      res.writeHead(code, { ...headers, "content-type": "application/json", ...extra }).end(JSON.stringify(data));
    const path = req.url!.split("?")[0]!;
    if (req.method === "GET") {
      const file = Object.hasOwn(FILES, path) ? FILES[path] : undefined;
      if (file) return void res.writeHead(200, { ...headers, "content-type": `${file[1]}; charset=utf-8` }).end(readFileSync(file[0]));
      if (path === "/healthz") return void reply(200, { ok: true, worker: worker.exitCode === null });
      if (path === "/session") return void reply(200, { needsCode: !!signupCode || !!accounts.prepare("SELECT 1 FROM users LIMIT 1").get() });
    }
    const token = tokenOf(req);
    const user = token ? auth.userFor(accounts, token) : undefined;
    if (req.method === "GET" && path === "/state") return void (user ? reply(200, state(ledger(user.businessId), user)) : reply(401, { error: "sign in first" }));
    if (req.method !== "POST") return void reply(404, { error: "not found" });
    // A browser cannot send this content type to another site without permission, which blocks cross-site posts.
    if (!req.headers["content-type"]?.startsWith("application/json")) return void reply(415, { error: "send JSON" });
    if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return void reply(403, { error: "request came from another site" });

    if (path === "/login" || path === "/signup" || path === "/recover") {
      const b = await body(req);
      // Behind a host's proxy the caller is the last forwarded address; earlier ones can be made up.
      const caller = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress).split(",").at(-1)!.trim();
      if (path === "/signup") { wrongCodes.check(caller); signups.check("all"); }
      const session: { token: string; recoveryCode?: string } = path === "/login" ? await auth.login(accounts, b.email, b.password)
        : path === "/recover" ? await auth.recover(accounts, b.email, b.code, b.password)
        : await auth.signup(accounts, b, signupCode).catch((e: Error) => { if (/invite code/.test(e.message)) wrongCodes.count(caller); throw e; });
      if (path === "/signup") signups.count("all");
      ledger(auth.userFor(accounts, session.token)!.businessId);
      return void reply(200, { ok: true, recoveryCode: session.recoveryCode }, { "set-cookie": cookie(session.token, auth.SESSION_DAYS * 86_400) });
    }
    if (!user) return void reply(401, { error: "sign in first" });
    if (path === "/logout") {
      auth.logout(accounts, token);
      return void reply(200, { ok: true }, { "set-cookie": cookie("", 0) });
    }
    if (path === "/password") {
      const b = await body(req);
      await auth.changePassword(accounts, token, b.current, b.password);
      return void reply(200, { state: "changed" });
    }
    if (path === "/team/add") {
      const b = await body(req);
      await auth.addMember(accounts, token, b.email, b.password);
      return void reply(200, { state: "added" });
    }
    if (path === "/team/remove") {
      auth.removeMember(accounts, token, (await body(req)).email);
      return void reply(200, { state: "removed" });
    }
    const db = ledger(user.businessId);
    if (path === "/kill") {
      if (!demo) return void reply(404, { error: "not found" });
      // Remember how far the latest job had got, so the screen can show where the kill landed.
      const jobId = listJobs(db).at(-1)?.id ?? null;
      killLog.push({ businessId: user.businessId, jobId, done: listItems(db).filter((i) => i.jobId === jobId && i.status !== "todo").length });
      worker.kill("SIGKILL");
      return void reply(200, { kills: killLog.length });
    }
    const handler = Object.hasOwn(post, path) ? post[path] : undefined;
    if (!handler) return void reply(404, { error: "not found" });
    reply(200, await handler(db, await body(req), user));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e: Error & { code?: string }) => {
      // Database and system errors are logged, not shown; our own messages are written for the user.
      const internal = !!e.code || e instanceof TypeError;
      if (internal) console.error(e);
      if (!res.headersSent) res.writeHead(internal ? 500 : 400, { ...headers, "content-type": "application/json" });
      res.end(JSON.stringify({ error: internal ? "something went wrong on our side" : e.message }));
    });
  });
  await new Promise<void>((done) => server.listen(port, host, done));
  startWorker();
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => { closing = true; worker.kill("SIGKILL"); server.close(); },
  };
}

if (import.meta.main) {
  if (existsSync(".env")) process.loadEnvFile(".env");
  // A short pause between messages, so the owner can watch a run and stop it.
  process.env.ITEM_DELAY_MS ??= "1500";
  const s = await startServer(Number(process.env.PORT || 4321));
  console.log(`Receipts on ${process.env.PUBLIC_URL || `http://127.0.0.1:${s.port}`}`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { void s.close().then(() => process.exit(0)); });
}

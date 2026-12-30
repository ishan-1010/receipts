import { startServer } from "../src/server.ts";

const s = await startServer(0, { dbPath: process.env.RECEIPTS_DB!, workerScript: "test/server-worker.ts" });
console.log(s.port);

import { startServer } from "../src/server.ts";

const s = await startServer(0, { dataDir: process.env.RECEIPTS_DATA!, workerScript: "test/server-worker.ts", demo: true });
console.log(s.port);

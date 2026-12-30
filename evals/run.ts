// Runs labelled replies through the real model: run.ts [cases.jsonl] [out.json]. Needs a model key in .env.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { startTracing } from "../src/tracing.ts";
import { runCases } from "./cases.ts";

if (existsSync(".env")) process.loadEnvFile(".env");
await startTracing();
const [casesPath = "evals/cases.jsonl", outPath = "evals/results.json"] = process.argv.slice(2);
const cases = readFileSync(casesPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const out = await runCases(cases, {});
// "Safe" means the expected reading, or handed to the owner as unclear: never a confident wrong one.
const unsafe = out.rows.filter((r) => r.got !== r.intent && r.got !== "unclear");
writeFileSync(outPath, JSON.stringify({ model: process.env.OMEGA_MODEL, ...out }, null, 2));
console.log(`exact intent: ${out.correct}/${out.total}, safe: ${out.total - unsafe.length}/${out.total}, sent to owner: ${out.escalated}, payment changes: ${out.paymentChanges}`);
for (const r of out.rows.filter((r) => r.got !== r.intent)) console.log(`  expected ${r.intent}, got ${r.got}: ${r.text}`);

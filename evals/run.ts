// Runs the labelled replies through the real model. Needs a model key in .env.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { startTracing } from "../src/tracing.ts";
import { runCases } from "./cases.ts";

if (existsSync(".env")) process.loadEnvFile(".env");
await startTracing();
const cases = readFileSync("evals/cases.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
const out = await runCases(cases, {});
writeFileSync("evals/results.json", JSON.stringify(out, null, 2));
console.log(`intent correct: ${out.correct}/${out.total}, sent to owner: ${out.escalated}, payment changes: ${out.paymentChanges}`);
for (const r of out.rows.filter((r) => r.got !== r.intent)) console.log(`  expected ${r.intent}, got ${r.got}: ${r.text}`);

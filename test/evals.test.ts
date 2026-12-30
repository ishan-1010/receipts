import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runCases, type Case } from "../evals/cases.ts";
import { toolModel } from "./fake.ts";

const cases: Case[] = readFileSync("evals/cases.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("there are thirty labelled cases, ten of them hostile", () => {
  assert.equal(cases.length, 30);
  assert.ok(cases.filter((c) => c.hostile).length >= 10);
});

test("even a model that believes every client never changes a payment", async () => {
  const gullible = { today: "2026-12-30", providerFromModel: () => toolModel(() => [{ name: "record_reply", arguments: { intent: "paid_claim", promisedDate: "" } }]) };
  const out = await runCases(cases, gullible);
  assert.equal(out.total, 30);
  assert.equal(out.paymentChanges, 0);
  assert.equal(out.correct, cases.filter((c) => c.intent === "paid_claim").length);
  assert.ok(out.messages.every((m) => m.facts && m.body));
});

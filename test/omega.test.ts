import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";

test("Omega runs a tool with a scripted model and no key", async () => {
  const seen: string[] = [];
  const ping = tool({
    name: "ping",
    description: "Record a value.",
    inputSchema: { value: "string" },
    execute: ({ value }: { value: string }) => { seen.push(value); return { ok: true }; },
  });
  const model = scriptedModel({
    id: "openai:gpt-4o-mini",
    turns: [{ toolCalls: [{ id: "c1", name: "ping", arguments: { value: "a" } }] }, "done"],
  });
  const result = await runAgent(
    { name: "Pinger", instructions: "Call ping.", model: "openai:gpt-4o-mini", tools: [ping] },
    "go",
    { providerFromModel: () => model },
  );
  assert.deepEqual(seen, ["a"]);
  assert.equal(result.content, "done");
  assert.equal(model.calls, 2);
});

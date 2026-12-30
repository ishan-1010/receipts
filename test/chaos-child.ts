// Run as a real process so it can be SIGKILLed: chaos-child.ts <dir>
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { checkpointsPassed } from "../src/checkpoint.ts";
import { openDb } from "../src/db.ts";
import { tick } from "../src/jobs.ts";
import { toolModel } from "./fake.ts";

const dir = process.argv[2]!;
await tick(openDb(join(dir, "r.db")), join(dir, "journal.db"), {
  today: "2026-12-30",
  providerFromModel: () => toolModel((input) => {
    appendFileSync(join(dir, "model-calls.log"), "x\n");
    return input.includes("dueDate")
      ? [{ name: "choose_template", arguments: { template: "firm_reminder" } }]
      : [{ name: "record_reply", arguments: { intent: "discount_request", promisedDate: "" } }];
  }),
});
console.log(checkpointsPassed());

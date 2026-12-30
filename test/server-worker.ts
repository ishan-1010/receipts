// The real worker with a stand-in model, for server tests.
import { runWorker } from "../src/worker.ts";
import { toolModel } from "./fake.ts";

await runWorker(process.env.RECEIPTS_DATA!, {
  today: "2026-12-30",
  providerFromModel: () => toolModel((input) => {
    if (input.includes("earlierMessages")) return [{ name: "choose_template", arguments: { template: "friendly_reminder" } }];
    if (input.startsWith("chase")) return ["INV-1", "INV-2", "INV-3"].map((invoiceId) => ({ name: "add_to_plan", arguments: { invoiceId, action: "reminder" } }))
      .concat({ name: "add_to_plan", arguments: { invoiceId: "INV-4", action: "final_notice" } });
    return [{ name: "record_reply", arguments: { intent: "paid_claim", promisedDate: "" } }];
  }),
});

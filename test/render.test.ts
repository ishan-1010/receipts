import assert from "node:assert/strict";
import { test } from "node:test";
import { render, TEMPLATES, type TemplateId } from "../src/render.ts";

const facts = { client: "Sharma", amountPaise: 700000, invoice: "INV-104", dueDate: "2026-12-15" };

test("every template fills from the facts with nothing left over", () => {
  for (const id of Object.keys(TEMPLATES) as TemplateId[]) assert.doesNotMatch(render(id, facts).body, /[{}]/);
  assert.equal(render("friendly_reminder", facts).body,
    "Hi Sharma, a friendly reminder that ₹7,000 is outstanding on invoice INV-104, due 15 December 2026. Could you let us know when to expect it?");
  assert.deepEqual(render("promise_ack", facts).receipt, { template: "promise_ack", ...facts });
});

test("paise are shown, never rounded away", () => {
  assert.match(render("firm_reminder", { ...facts, amountPaise: 12345650 }).body, /₹1,23,456\.50 /);
});

test("a client name containing a placeholder is not expanded", () => {
  assert.match(render("firm_reminder", { ...facts, client: "{amount}" }).body, /^Hi \{amount\}, ₹7,000/);
});

test("an unknown template is refused", () => {
  assert.throws(() => render("threaten" as TemplateId, facts), /unknown template/);
});

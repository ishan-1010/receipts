import assert from "node:assert/strict";
import { test } from "node:test";
import { mark, traced, useTracer } from "../src/tracing.ts";

function fakeTracer() {
  const spans: any[] = [];
  const tracer = {
    startActiveSpan: (name: string, fn: (s: any) => any) => {
      const span = { name, attrs: {} as Record<string, unknown>, ended: false, error: "",
        setAttributes(a: object) { Object.assign(this.attrs, a); },
        setStatus(s: { message?: string }) { this.error = s.message ?? "error"; },
        end() { this.ended = true; } };
      spans.push(span);
      return fn(span);
    },
  };
  return { spans, tracer };
}

test("without a tracer the work still runs", async () => {
  useTracer(undefined);
  assert.equal(await traced("x", {}, async () => 7), 7);
  mark("y", {});
});

test("spans carry attributes, record failures and always end", async () => {
  const { spans, tracer } = fakeTracer();
  useTracer(tracer);
  await traced("ok", { "input.value": "a" }, async (set) => set({ "output.value": "b" }));
  await assert.rejects(traced("bad", {}, async () => { throw new Error("boom"); }), /boom/);
  mark("outbox.send", { key: "k", result: "duplicate" });
  useTracer(undefined);
  assert.deepEqual(spans.map((s) => [s.name, s.ended, s.error]), [["ok", true, ""], ["bad", true, "boom"], ["outbox.send", true, ""]]);
  assert.deepEqual(spans[0].attrs, { "input.value": "a", "output.value": "b" });
  assert.equal(spans[2].attrs.result, "duplicate");
});

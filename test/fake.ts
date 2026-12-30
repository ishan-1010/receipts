import { functionModel, lastToolOutputs } from "@future-agi/omega-core/testing";

type Call = { name: string; arguments: Record<string, any> };

/** A stand-in model: makes the calls chosen for this input, then says "done". No key, no network. */
export const toolModel = (calls: (input: string) => Call[]) =>
  functionModel({
    id: "openai:gpt-4o-mini",
    respond: (request) => {
      if (lastToolOutputs(request).length) return "done";
      const input = String(request.messages.findLast((m) => m.role === "user")?.content ?? "");
      const toolCalls = calls(input).map((c, i) => ({ id: `c${i}`, ...c }));
      return toolCalls.length ? { toolCalls } : "done";
    },
  });

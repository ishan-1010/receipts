/** Future AGI tracing. Without FI keys, or if it cannot start, everything here does nothing. */
type Attrs = Record<string, string | number | boolean>;

let tracer: any;
let provider: any;
export const useTracer = (t: any): void => { tracer = t; };

export async function startTracing(): Promise<boolean> {
  if (!process.env.FI_API_KEY || !process.env.FI_SECRET_KEY) return false;
  try {
    const { register, ProjectType } = await import("@traceai/fi-core");
    // Not batched: a span should leave at once, because this process can be killed at any moment.
    provider = register({ projectName: "receipts", projectType: ProjectType.OBSERVE, batch: false });
    tracer = provider.getTracer("receipts");
    return true;
  } catch (e) {
    console.error("tracing is off:", (e as Error).message);
    return false;
  }
}

export function traced<T>(name: string, attrs: Attrs, fn: (set: (more: Attrs) => void) => Promise<T>): Promise<T> {
  if (!tracer) return fn(() => {});
  return tracer.startActiveSpan(name, async (span: any) => {
    span.setAttributes(attrs);
    try {
      return await fn((more) => span.setAttributes(more));
    } catch (e) {
      span.setStatus({ code: 2, message: (e as Error).message });
      throw e;
    } finally {
      span.end();
    }
  });
}

/** A single-point event, such as an outbox write or a blocked duplicate. */
export function mark(name: string, attrs: Attrs): void {
  tracer?.startActiveSpan(name, (span: any) => { span.setAttributes(attrs); span.end(); });
}

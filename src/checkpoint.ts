let passed = 0;
export const checkpointsPassed = () => passed;

/** Test hook for crash recovery: with CRASH_AT=n the process is SIGKILLed at the n-th checkpoint. */
export function checkpoint(_name: string): void {
  passed++;
  if (passed === Number(process.env.CRASH_AT)) process.kill(process.pid, "SIGKILL");
}

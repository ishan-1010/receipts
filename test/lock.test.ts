import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acquireLock } from "../src/lock.ts";

test("only one process holds the worker lock, and the OS frees it when that process is killed", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "receipts-lock-")), "w.lock");
  const holder = spawn(process.execPath, ["--import", "tsx", "test/lock-child.ts", path]);
  const [out] = await once(holder.stdout, "data");
  assert.equal(String(out).trim(), "locked");
  assert.equal(acquireLock(path), null);
  holder.kill("SIGKILL");
  await once(holder, "exit");
  const lock = acquireLock(path);
  assert.ok(lock);
  lock.close();
});

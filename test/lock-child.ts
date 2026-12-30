import { acquireLock } from "../src/lock.ts";

const lock = acquireLock(process.argv[2]!);
console.log(lock ? "locked" : "busy");
if (lock) setInterval(() => lock.isOpen, 1000);

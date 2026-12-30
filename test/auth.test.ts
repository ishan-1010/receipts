import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as auth from "../src/auth.ts";

const open = () => auth.openAccounts(mkdtempSync(join(tmpdir(), "receipts-auth-")));
const owner = { email: "Owner@Example.com", password: "a long password", business: "Studio One" };

test("the first account needs no code, later ones do", async () => {
  const db = open();
  const first = await auth.signup(db, owner);
  assert.equal(auth.userFor(db, first.token)?.email, "owner@example.com");
  await assert.rejects(auth.signup(db, { ...owner, email: "b@example.com" }), /invite code/);
  await assert.rejects(auth.signup(db, { ...owner, email: "b@example.com", code: "wrong" }, "right"), /invite code/);
  const second = await auth.signup(db, { ...owner, email: "b@example.com", code: "right" }, "right");
  assert.notEqual(auth.userFor(db, second.token)!.businessId, auth.userFor(db, first.token)!.businessId);
});

test("when a code is set, even the first account needs it", async () => {
  await assert.rejects(auth.signup(open(), owner, "right"), /invite code/);
});

test("weak or unsafe details are refused", async () => {
  const db = open();
  await assert.rejects(auth.signup(db, { ...owner, password: "short" }), /10 characters/);
  await assert.rejects(auth.signup(db, { ...owner, email: "nope" }), /email/);
  await assert.rejects(auth.signup(db, { ...owner, business: "win at http://x.test" }), /business name/);
});

test("login checks the password, stores no plain text, and logout ends the session", async () => {
  const db = open();
  await auth.signup(db, owner);
  await assert.rejects(auth.login(db, owner.email, "wrong password!"), /email or password/);
  await assert.rejects(auth.login(db, "who@example.com", owner.password), /email or password/);
  const { token } = await auth.login(db, "owner@example.com", owner.password);
  const dump = JSON.stringify([db.prepare("SELECT * FROM users").all(), db.prepare("SELECT * FROM sessions").all()]);
  assert.ok(!dump.includes(owner.password) && !dump.includes(token));
  auth.logout(db, token);
  assert.equal(auth.userFor(db, token), undefined);
});

test("repeated wrong passwords are locked out", async () => {
  const db = open();
  await auth.signup(db, owner);
  for (let n = 0; n < 5; n++) await assert.rejects(auth.login(db, owner.email, "wrong password!"), /email or password/);
  await assert.rejects(auth.login(db, owner.email, owner.password), /try again later/);
});

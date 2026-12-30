import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

test("changing a password needs the current one and ends other sessions", async () => {
  const db = open();
  const first = await auth.signup(db, owner);
  const other = await auth.login(db, owner.email, owner.password);
  await assert.rejects(auth.changePassword(db, other.token, "not it at all", "a brand new password"), /current password/);
  await assert.rejects(auth.changePassword(db, other.token, owner.password, "short"), /10 characters/);
  await auth.changePassword(db, other.token, owner.password, "a brand new password");
  assert.equal(auth.userFor(db, first.token), undefined);
  assert.ok(auth.userFor(db, other.token));
  await assert.rejects(auth.login(db, owner.email, owner.password), /email or password/);
  await auth.login(db, owner.email, "a brand new password");
});

test("a recovery code resets a forgotten password once", async () => {
  const db = open();
  const { token, recoveryCode } = await auth.signup(db, owner);
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM users").all()).includes(recoveryCode));
  await assert.rejects(auth.recover(db, owner.email, "wrong-code", "a brand new password"), /recovery code/);
  const next = await auth.recover(db, owner.email, recoveryCode, "a brand new password");
  assert.equal(auth.userFor(db, token), undefined);
  assert.ok(auth.userFor(db, next.token));
  assert.notEqual(next.recoveryCode, recoveryCode);
  await assert.rejects(auth.recover(db, owner.email, recoveryCode, "yet another password"), /recovery code/);
});

test("an owner adds and removes teammates, who share the business but cannot manage it", async () => {
  const db = open();
  const boss = await auth.signup(db, owner);
  await auth.addMember(db, boss.token, "Helper@example.com", "temporary pass 1");
  const helper = await auth.login(db, "helper@example.com", "temporary pass 1");
  const who = auth.userFor(db, helper.token)!;
  assert.equal(who.businessId, auth.userFor(db, boss.token)!.businessId);
  assert.equal(who.role, "member");
  await assert.rejects(auth.addMember(db, helper.token, "x@example.com", "temporary pass 2"), /only the owner/);
  await assert.rejects(auth.addMember(db, boss.token, "helper@example.com", "temporary pass 2"), /already has an account/);
  assert.equal(auth.userOfBusiness(db, who.businessId)!.email, "owner@example.com");
  assert.deepEqual(auth.members(db, who.businessId).map((m) => m.email), ["owner@example.com", "helper@example.com"]);
  assert.throws(() => auth.removeMember(db, boss.token, "owner@example.com"), /teammate/);
  auth.removeMember(db, boss.token, "helper@example.com");
  assert.equal(auth.userFor(db, helper.token), undefined);
});

test("an accounts file from before teammates is upgraded without losing anyone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "receipts-old-"));
  const old = new DatabaseSync(join(dir, "accounts.db"));
  old.exec("CREATE TABLE users (email TEXT PRIMARY KEY, hash TEXT NOT NULL, businessId TEXT UNIQUE NOT NULL, businessName TEXT NOT NULL)");
  old.prepare("INSERT INTO users VALUES (?, ?, ?, ?)").run("old@example.com", "00:00", "b1", "Old Co");
  old.close();
  const db = auth.openAccounts(dir);
  assert.equal(auth.userOfBusiness(db, "b1")!.role, "owner");
});

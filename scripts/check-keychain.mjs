#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage: npm run build && node scripts/check-keychain.mjs
// Puts an entry into the keychain of this system, reads it back and deletes it, as `novitora login` does. The tests use
// a made-up keychain, so only this shows whether the real one still works. It needs a desktop, or a machine of GitHub.
import { randomUUID } from "node:crypto";
import { systemKeychain } from "../dist/sign-in/keychain.js";

const fail = (message) => {
  console.error(`check-keychain: ${message}`);
  process.exit(1);
};
const keychain = systemKeychain(() => console.error("check-keychain: it takes long"));
const account = `check-${randomUUID()}`;
const value = Buffer.from(randomUUID()).toString("base64");
const began = Date.now();
try {
  if ((await keychain("get", account)) !== null) fail("an entry is there before it was made");
  await keychain("set", account, value);
  if ((await keychain("check", account)) !== value) fail("what comes back is not what went in");
  await keychain("delete", account);
  if ((await keychain("get", account)) !== null) fail("the entry is still there after it was deleted");
  await keychain("delete", account);
} catch (error) {
  fail(error.message);
}
console.log(`check-keychain: ok on ${process.platform}, 6 calls in ${Date.now() - began} ms`);

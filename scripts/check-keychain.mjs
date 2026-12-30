#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage: npm run build && node scripts/check-keychain.mjs [<cli.js>]
// Keeps a made-up key in the real keychain of this system with the built command, uses it and deletes it. The tests use a
// made-up keychain, so only this shows whether the real one still works. It needs a desktop, or a machine of GitHub, and
// asks nobody but a small server of its own.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = resolve(process.argv[2] ?? "dist/cli.js");
const dir = mkdtempSync(join(tmpdir(), "novitora-keychain-"));
const key = `nvt_live_eu_madeup${Date.now()}`;
let asked = 0;
const server = createServer((request, response) => {
  const isOurs = request.headers.authorization === `Bearer ${key}`;
  if (isOurs) asked++;
  const caller = { type: "key", name: "Check", scopes: ["read"], caps: [] };
  const account = { id: "acct_1", name: "Check", test: false, credits: { available: 1, held: 0 }, caller };
  const refusal = { error: { code: "invalid_key", message: "No such key." } };
  response.writeHead(isOurs ? 200 : 401, { "content-type": "application/json" });
  response.end(JSON.stringify(isOurs ? account : refusal));
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));

const { NOVITORA_API_KEY: _, NOVITORA_PROFILE: __, ...rest } = process.env;
const address = `http://127.0.0.1:${server.address().port}`;
const env = { ...rest, NOVITORA_BASE_URL: address, XDG_CONFIG_HOME: dir, APPDATA: dir };
const novitora = (args, input = "") =>
  new Promise((done, fail) => {
    const child = spawn(process.execPath, [cli, ...args], { env });
    let said = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (text) => {
        said += text;
      });
    }
    child.on("error", fail).on("close", (code) => done({ code, said }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
const files = () => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((one) => one.isFile());
const must = (isTrue, message, said) => {
  if (!isTrue) throw new Error(`${message}: ${said.trim().replaceAll(key, "(the key)")}`);
};

const began = Date.now();
try {
  const login = await novitora(["login", "--key-stdin"], key);
  must(login.code === 0 && login.said.includes("in the keychain of this computer"), "no keychain took it", login.said);
  const texts = files().map((one) => readFileSync(join(one.parentPath, one.name), "utf8"));
  must(texts.length > 0 && !texts.some((text) => text.includes(key)), "the key lies in a file", login.said);
  const before = asked;
  const who = await novitora(["whoami"]);
  must(who.code === 0 && asked > before, "what comes back is not what went in", who.said);
  const logout = await novitora(["logout"]);
  must(logout.code === 0 && !logout.said.includes("may still be there"), "it was not deleted", logout.said);
  must(files().length === 0, "a file is left", logout.said);
  console.log(`check-keychain: ok on ${process.platform}, in ${Date.now() - began} ms`);
} catch (error) {
  console.error(`check-keychain: ${error.message}`);
  await novitora(["logout"]);
  process.exitCode = 1;
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
}

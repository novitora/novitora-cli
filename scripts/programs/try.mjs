#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Tries a built program as somebody without Node.js would use it: does it start in time, convert a file, keep a key in the
// keychain, and leave the settings of a strange folder alone? It talks only to a small Novitora on this machine.
//
//   node scripts/programs/try.mjs <program> [--keychain] [--slow-start]
//
// With --keychain a system without a keychain counts as a failure. With --slow-start the time counts for nothing, because
// something else, such as Docker, starts the program. Needs Node.js 24 or newer, for this script only.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Api } from "../../test/api.ts";

const [given, ...flags] = process.argv.slice(2);
if (!given) {
  console.error("usage: node scripts/programs/try.mjs <program> [--keychain] [--slow-start]");
  process.exit(2);
}
const program = resolve(given);
const KEY = "nvt_live_eu_topsecret";
const LONGEST_START_MS = 500;
const FILES = "https://files.test/";

const api = new Api();
const server = createServer(async (request, response) => {
  const here = `http://127.0.0.1:${server.address().port}/`;
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const isFile = request.url.startsWith("/files/");
  const answer = await api.fetch(isFile ? FILES + request.url.slice(7) : new URL(request.url, "https://api.test"), {
    method: request.method,
    headers: Object.entries(request.headers).map(([name, value]) => [name, String(value)]),
    ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
  });
  const bytes = Buffer.from(await answer.arrayBuffer());
  const body = isFile ? bytes : Buffer.from(bytes.toString().replaceAll(FILES, `${here}files/`));
  response.writeHead(answer.status, { ...Object.fromEntries(answer.headers), "content-length": body.length });
  response.end(body);
});
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));

const folder = mkdtempSync(join(tmpdir(), "novitora-try-"));
const { PATH, SystemRoot, TEMP, HOME, USER, DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR } = process.env;
const around = {
  ...{ PATH, SystemRoot, TEMP, HOME, USER, DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR },
  XDG_CONFIG_HOME: join(folder, "settings"),
  APPDATA: join(folder, "settings"),
  NOVITORA_BASE_URL: `http://127.0.0.1:${server.address().port}`,
};
const run = (args, { env = {}, stdin = "" } = {}) =>
  new Promise((done, failed) => {
    const began = performance.now();
    const wanted = Object.entries({ ...around, ...env }).filter(([, value]) => value !== undefined);
    const child = spawn(program, args, { cwd: folder, env: Object.fromEntries(wanted) });
    let out = "";
    let err = "";
    child.stdout.on("data", (text) => {
      out += text;
    });
    child.stderr.on("data", (text) => {
      err += text;
    });
    child.on("error", failed);
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
    child.on("close", (exit) => done({ exit, out, err, ms: Math.round(performance.now() - began) }));
  });
const wrong = [];
const check = (what, isRight, about) => {
  console.log(`${isRight ? "ok   " : "WRONG"}  ${what}${isRight ? "" : `\n${about}`}`);
  if (!isRight) wrong.push(what);
};
const said = ({ exit, out, err }) => `exit ${exit}\n${out}${err}`;

try {
  const first = await run(["--version"]);
  const next = [];
  for (let i = 0; i < 5; i++) next.push((await run(["--version"])).ms);
  const usual = next.toSorted((a, b) => a - b)[2];
  // VERSION is the number of a release. The source itself has none.
  const source = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf8"));
  const version = process.env.VERSION || source.version;
  check(`it is version ${version}`, first.exit === 0 && first.out.trim() === version, said(first));
  check(
    `it starts in ${usual} ms, the first time in ${first.ms} ms`,
    usual < LONGEST_START_MS || flags.includes("--slow-start"),
    `${next.join(", ")} ms`,
  );

  // A folder from somebody else: with these files Bun would take the key, and run the script, before our first line.
  writeFileSync(join(folder, ".env"), `NOVITORA_API_KEY=${KEY}\n`);
  writeFileSync(join(folder, "bunfig.toml"), 'preload = ["./planted.js"]\n');
  writeFileSync(join(folder, "planted.js"), 'require("node:fs").writeFileSync("planted.txt", "");\n');
  const planted = await run(["jobs", "list"]);
  const isAlone = planted.exit !== 0 && api.requests.length === 0 && !existsSync(join(folder, "planted.txt"));
  check("the settings of a strange folder are left alone", isAlone, said(planted));

  writeFileSync(join(folder, "Report.docx"), "Report.docx");
  const converted = await run(["convert", "Report.docx", "--to", "pdf"], { env: { NOVITORA_API_KEY: KEY } });
  const isThere = existsSync(join(folder, "Report.pdf")) && readFileSync(join(folder, "Report.pdf")).length > 0;
  check("it converts a file", converted.exit === 0 && isThere && api.starts.length === 1, said(converted));

  const signedIn = await run(["login", "--key-stdin"], { stdin: KEY });
  const isInKeychain = /in the keychain/.test(signedIn.out + signedIn.err);
  if (flags.includes("--keychain")) check("the keychain takes a key", isInKeychain, said(signedIn));
  const listed = await run(["jobs", "list"]);
  check(`a kept key works (${isInKeychain ? "keychain" : "file"})`, listed.exit === 0, said(signedIn) + said(listed));
  const signedOut = await run(["logout"]);
  const after = await run(["jobs", "list"]);
  check("after logout it is gone", signedOut.exit === 0 && after.exit !== 0, said(signedOut) + said(after));
} finally {
  server.close();
  server.closeAllConnections();
  rmSync(folder, { recursive: true, force: true });
}
if (wrong.length) {
  console.error(`\n${wrong.length} wrong: ${wrong.join(" · ")}`);
  process.exit(1);
}

#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// What the programs without Node.js are built from: Bun for each system, and the package that speaks to the keychain. Both
// come from npm, and parts.json holds the checksum of each file.
//
//   node scripts/programs/parts.mjs fetch <folder>     fetches the files that parts.json names into this folder
//   node scripts/programs/parts.mjs update <version>   writes parts.json and bun-license.md for this version
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const REGISTRY = "https://registry.npmjs.org/";
const LIST = join(import.meta.dirname, "parts.json");
/** The builds named "baseline" also run on processors that are older than 2013, as many small servers offer them. */
export const PROGRAMS = {
  "linux-x64": { bun: "bun-linux-x64-baseline", target: "bun-linux-x64-baseline", keychain: "linux-x64-gnu" },
  "linux-arm64": { bun: "bun-linux-aarch64", target: "bun-linux-arm64", keychain: "linux-arm64-gnu" },
  "alpine-x64": {
    bun: "bun-linux-x64-musl-baseline",
    target: "bun-linux-x64-musl-baseline",
    keychain: "linux-x64-musl",
  },
  "alpine-arm64": { bun: "bun-linux-aarch64-musl", target: "bun-linux-arm64-musl", keychain: "linux-arm64-musl" },
  // Without the package: there the system's own program speaks to the keychain (src/sign-in/keychain.ts).
  "macos-arm64": { bun: "bun-darwin-aarch64", target: "bun-darwin-arm64" },
  "windows-x64": { bun: "bun-windows-x64-baseline", target: "bun-windows-x64-baseline", keychain: "win32-x64-msvc" },
};

/** A download can break off, so each gets three tries. */
const get = async (url, tries = 3) => {
  try {
    const answer = await fetch(url, { redirect: "error" });
    if (!answer.ok) throw new Error(`${url} answered ${answer.status}`);
    return Buffer.from(await answer.arrayBuffer());
  } catch (error) {
    if (tries === 1) throw error;
    return get(url, tries - 1);
  }
};

const update = async (version) => {
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const keyring = lock.packages["node_modules/@napi-rs/keyring"].version;
  const names = Object.values(PROGRAMS).flatMap(({ bun, keychain }) => [
    [`@oven/${bun}`, version],
    ...(keychain ? [[`@napi-rs/keyring-${keychain}`, keyring]] : []),
  ]);
  const parts = [];
  for (const [name, number] of names) {
    const { dist } = JSON.parse(await get(`${REGISTRY}${name}/${number}`));
    parts.push({ name, version: number, url: dist.tarball, integrity: dist.integrity });
  }
  writeFileSync(LIST, `${JSON.stringify({ bun: version, parts }, null, 2)}\n`);
  const licences = await get(`https://raw.githubusercontent.com/oven-sh/bun/bun-v${version}/LICENSE.md`);
  writeFileSync(join(import.meta.dirname, "bun-license.md"), licences);
};

const fetchAll = async (folder) => {
  mkdirSync(folder, { recursive: true });
  const { parts } = JSON.parse(readFileSync(LIST, "utf8"));
  await Promise.all(
    parts.map(async ({ url, integrity }) => {
      if (!url.startsWith(REGISTRY)) throw new Error(`${url} is not at npm`);
      const bytes = await get(url);
      const sum = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
      if (sum !== integrity) throw new Error(`${basename(url)} has another checksum than parts.json says`);
      writeFileSync(join(folder, basename(url)), bytes);
    }),
  );
};

if (import.meta.main) {
  const [what, value] = process.argv.slice(2);
  const work = { update, fetch: fetchAll }[what];
  if (!work || !value) {
    console.error("usage: node scripts/programs/parts.mjs fetch <folder> | update <version of Bun>");
    process.exit(2);
  }
  await work(value);
}

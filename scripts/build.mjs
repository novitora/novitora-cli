#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage: node scripts/build.mjs
// Builds dist/: the types with tsc, and with esbuild the program (cli.js) and what others import (index.js). The packages
// of others go inside, so a new version of one of them reaches nobody without a release of ours. Only @novitora/sdk and the
// keychain package, which is machine code, stay outside, at the exact versions in package.json. The licences of what is inside go into dist/licenses.txt. The files are
// not made smaller, so that anybody can read what gets the key.
import { execFileSync } from "node:child_process";
import { chmodSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

rmSync("dist", { recursive: true, force: true });
const compiler = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
execFileSync(process.execPath, [compiler, "-p", "tsconfig.json", "--emitDeclarationOnly", "--sourceMap", "false"], {
  stdio: "inherit",
});

const header = readFileSync("src/index.ts", "utf8").split("\n").slice(0, 3).join("\n");
const { metafile } = await build({
  // The last one is a program too, which the command starts beside itself (src/sign-in/keychain.ts).
  entryPoints: {
    cli: "src/cli.ts",
    index: "src/index.ts",
    "keychain-program": "src/sign-in/keychain-program.ts",
  },
  outdir: "dist",
  bundle: true,
  splitting: true,
  chunkNames: "program",
  external: ["@novitora/sdk"],
  platform: "node",
  target: "node22",
  format: "esm",
  charset: "utf8",
  legalComments: "none",
  metafile: true,
  logLevel: "warning",
  banner: { js: header },
});
chmodSync("dist/cli.js", 0o755);

const folders = Object.keys(metafile.inputs).flatMap((path) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(path) ?? []);
const packages = [...new Set(folders)].sort();
const texts = packages.map((folder) => {
  const { name, version, license } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
  const file = readdirSync(folder)
    .sort()
    .find((one) => /^licen[cs]e/i.test(one));
  if (!file) throw new Error(`build: ${name} has no licence file`);
  return `${name} ${version} (${license})\n\n${readFileSync(join(folder, file), "utf8").trim()}\n`;
});
writeFileSync("dist/licenses.txt", texts.join(`\n${"-".repeat(80)}\n\n`));
console.log(`build: ${Object.keys(metafile.outputs).join(", ")}, with ${packages.join(", ")} inside`);

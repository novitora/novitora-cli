#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage: npm run build && node scripts/pack-check.mjs
//        node scripts/pack-check.mjs <tarball>
// Packs the CLI as npm would publish it, or takes the tarball of a release, checks the file list, then installs it into
// an empty project, looks that it brings only @novitora/sdk and the keychain package with it, and runs the `novitora`
// binary. Fails loudly on anything missing or extra.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const fail = (message) => {
  console.error(`pack-check: ${message}`);
  process.exit(1);
};
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

const scratch = mkdtempSync(join(tmpdir(), "novitora-cli-pack-"));
try {
  const given = process.argv[2] ? [resolve(process.argv[2])] : [];
  const [packed] = JSON.parse(run("npm", ["pack", "--json", "--pack-destination", scratch, ...given]));
  const files = packed.files.map((f) => f.path).sort();

  const tarballPath = join(scratch, packed.filename);
  const required = [
    "LICENSE",
    "NOTICE",
    "README.md",
    "package.json",
    "dist/cli.js",
    "dist/index.js",
    "dist/index.d.ts",
    "dist/keychain-program.js",
    "dist/licenses.txt",
    "output.schema.json",
  ];
  for (const path of required) if (!files.includes(path)) fail(`${path} is missing from the package`);
  const stray = files.filter(
    (path) => !/^(LICENSE|NOTICE|README\.md|package\.json|output\.schema\.json|dist\/.+)$/.test(path),
  );
  if (stray.length) fail(`files that should not ship: ${stray.join(", ")}`);
  if (files.some((path) => path.endsWith(".map"))) fail("source maps are in the package");
  const cliMode = packed.files.find((f) => f.path === "dist/cli.js")?.mode ?? 0;
  if (!(cliMode & 0o111)) fail("dist/cli.js is not executable");

  const project = join(scratch, "project");
  run("mkdir", ["-p", project]);
  writeFileSync(join(project, "package.json"), '{ "name": "pack-check", "private": true }\n');
  run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", tarballPath], project);

  // Nothing of others comes along, so none of it can change under a version of ours that is out.
  const installed = JSON.parse(readFileSync(join(project, "node_modules/.package-lock.json"), "utf8")).packages;
  const { dependencies, optionalDependencies } = JSON.parse(
    readFileSync(join(project, "node_modules/novitora/package.json"), "utf8"),
  );
  // The keychain package is machine code, so it comes with one more for this system. It names that one exactly itself.
  const [[keychain, exact], ...more] = Object.entries(optionalDependencies);
  if (more.length > 0) fail("more than the keychain package is optional");
  const isKeychain = (path) => path === `node_modules/${keychain}` || path.startsWith(`node_modules/${keychain}-`);
  const parts = Object.keys(installed).filter(isKeychain);
  if (parts.length < 2) fail(`${keychain} did not come with the one for this system: ${parts.join(", ")}`);
  for (const path of parts)
    if (installed[path].version !== exact) fail(`${path} came as ${installed[path].version}, not ${exact}`);
  const names = Object.keys(installed)
    .filter((path) => !isKeychain(path))
    .sort()
    .join(", ");
  if (names !== "node_modules/@novitora/sdk, node_modules/novitora") fail(`an install brings ${names}`);
  const sdk = installed["node_modules/@novitora/sdk"].version;
  if (dependencies["@novitora/sdk"] !== sdk) fail(`@novitora/sdk is not named by its exact number: ${sdk} came`);

  const bin = join(project, "node_modules", ".bin", "novitora");
  const version = run(bin, ["--version"], project).trim();
  if (version !== packed.version) fail(`novitora --version prints ${version}, package is ${packed.version}`);
  const help = run(bin, ["convert", "--help"], project);
  if (!help.includes("--to <format>")) fail("novitora convert --help does not describe --to");

  console.log(
    `pack-check: ${packed.filename} ok, ${files.length} files, ${packed.size} bytes, novitora ${version} runs`,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

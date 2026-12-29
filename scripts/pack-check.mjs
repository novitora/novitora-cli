#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage: npm run build && node scripts/pack-check.mjs
// Packs the CLI as npm would publish it, checks the file list, then installs the tarball into an empty
// project and runs the `novitora` binary from it. Fails loudly on anything missing or extra.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fail = (message) => {
  console.error(`pack-check: ${message}`);
  process.exit(1);
};
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

const generatedShrinkwrap = !existsSync("npm-shrinkwrap.json");
if (generatedShrinkwrap) {
  run("node", ["scripts/make-shrinkwrap.mjs"]);
}

const scratch = mkdtempSync(join(tmpdir(), "novitora-cli-pack-"));
try {
  const [packed] = JSON.parse(run("npm", ["pack", "--json", "--pack-destination", scratch]));
  const files = packed.files.map((f) => f.path).sort();

  if (!files.includes("npm-shrinkwrap.json")) {
    fail("npm-shrinkwrap.json is missing from the packed tarball");
  }
  const tarballPath = join(scratch, packed.filename);
  const shrinkwrap = JSON.parse(run("tar", ["-xOzf", tarballPath, "package/npm-shrinkwrap.json"]));
  const devEntries = Object.entries(shrinkwrap.packages ?? {}).filter(([k, v]) => k !== "" && v.dev);
  if (devEntries.length > 0 || shrinkwrap.packages?.[""]?.devDependencies) {
    fail(`npm-shrinkwrap.json contains dev dependencies (${devEntries.length} entries)`);
  }
  if (!shrinkwrap.packages?.["node_modules/@novitora/sdk"]?.version) {
    fail("npm-shrinkwrap.json does not pin @novitora/sdk");
  }
  const required = [
    "LICENSE",
    "NOTICE",
    "README.md",
    "package.json",
    "dist/cli.js",
    "dist/index.js",
    "dist/index.d.ts",
    "output.schema.json",
  ];
  for (const path of required) if (!files.includes(path)) fail(`${path} is missing from the package`);
  const stray = files.filter(
    (path) =>
      !/^(LICENSE|NOTICE|README\.md|package\.json|npm-shrinkwrap\.json|output\.schema\.json|dist\/.+)$/.test(path),
  );
  if (stray.length) fail(`files that should not ship: ${stray.join(", ")}`);
  if (files.some((path) => path.endsWith(".map"))) fail("source maps are in the package");
  const cliMode = packed.files.find((f) => f.path === "dist/cli.js")?.mode ?? 0;
  if (!(cliMode & 0o111)) fail("dist/cli.js is not executable");

  const project = join(scratch, "project");
  run("mkdir", ["-p", project]);
  writeFileSync(join(project, "package.json"), '{ "name": "pack-check", "private": true }\n');
  run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", tarballPath], project);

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
  if (generatedShrinkwrap) rmSync("npm-shrinkwrap.json", { force: true });
}

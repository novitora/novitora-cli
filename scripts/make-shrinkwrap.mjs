#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Usage: node scripts/make-shrinkwrap.mjs
// Derives a production-only npm-shrinkwrap.json from package-lock.json and package.json, recording the resolved
// runtime tree with devDependencies stripped so consumer installs do not pull dev tools (npm/cli#4323). Direct
// runtime dependencies are exact-pinned in package.json.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

if (!existsSync("package-lock.json")) {
  console.error("make-shrinkwrap: package-lock.json not found");
  process.exit(1);
}

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));

const prodPackages = {};
for (const [key, entry] of Object.entries(lock.packages ?? {})) {
  if (key === "") {
    const root = { ...entry, name: pkg.name, version: pkg.version };
    delete root.devDependencies;
    prodPackages[""] = root;
    continue;
  }
  if (entry.dev) continue;
  prodPackages[key] = entry;
}

if (!prodPackages["node_modules/@novitora/sdk"]) {
  console.error("make-shrinkwrap: @novitora/sdk missing from production packages in package-lock.json");
  process.exit(1);
}

const shrinkwrap = {
  ...lock,
  name: pkg.name,
  version: pkg.version,
  packages: prodPackages,
};

writeFileSync("npm-shrinkwrap.json", `${JSON.stringify(shrinkwrap, null, 2)}\n`);
console.log(
  `make-shrinkwrap: wrote ${Object.keys(prodPackages).length - 1} production packages (version ${pkg.version})`,
);

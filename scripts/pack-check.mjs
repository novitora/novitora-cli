#!/usr/bin/env node
// Usage: npm run build && node scripts/pack-check.mjs
// Packs the CLI as npm would publish it, checks the file list, then installs the tarball into an empty
// project and runs the `novitora` binary from it. Fails loudly on anything missing or extra.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fail = (message) => {
  console.error(`pack-check: ${message}`);
  process.exit(1);
};
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

const scratch = mkdtempSync(join(tmpdir(), "novitora-cli-pack-"));
try {
  const [packed] = JSON.parse(run("npm", ["pack", "--json", "--pack-destination", scratch]));
  const files = packed.files.map((f) => f.path).sort();

  if (!files.includes("npm-shrinkwrap.json")) {
    fail(
      "npm-shrinkwrap.json is missing: it pins @novitora/sdk and every other dependency for npx and the GitHub " +
        "Action. Run `npm install`, then `npm shrinkwrap` (with @novitora/sdk on npm), and commit npm-shrinkwrap.json.",
    );
  }
  const required = ["LICENSE", "README.md", "package.json", "dist/cli.js", "dist/index.js", "dist/index.d.ts"];
  for (const path of required) if (!files.includes(path)) fail(`${path} is missing from the package`);
  const stray = files.filter(
    (path) => !/^(LICENSE|README\.md|package\.json|npm-shrinkwrap\.json|dist\/.+)$/.test(path),
  );
  if (stray.length) fail(`files that should not ship: ${stray.join(", ")}`);
  if (files.some((path) => path.endsWith(".map"))) fail("source maps are in the package");
  const cliMode = packed.files.find((f) => f.path === "dist/cli.js")?.mode ?? 0;
  if (!(cliMode & 0o111)) fail("dist/cli.js is not executable");

  const project = join(scratch, "project");
  run("mkdir", ["-p", project]);
  writeFileSync(join(project, "package.json"), '{ "name": "pack-check", "private": true }\n');
  run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", join(scratch, packed.filename)], project);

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

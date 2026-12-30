#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Builds the command line as one program for each system, which needs no Node.js. Bun packs them all on one machine with
// Linux and an Intel or AMD processor, without a network. The same source gives the same bytes every time, so that
// somebody else can build them again and compare.
//
//   node scripts/programs/parts.mjs fetch <parts>
//   npm run build && node scripts/programs/build.mjs <parts> <out> [name...]
//
// It writes <out>/<name>/novitora, on Windows novitora.exe, the licences of all that is in them (THIRD-PARTY.txt), and
// SHA256SUMS over both. The names are those in parts.mjs. The program for macOS is not signed yet, so macOS does not
// start it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROGRAMS } from "./parts.mjs";

const [from, to, ...asked] = process.argv.slice(2);
const names = asked.length ? asked : Object.keys(PROGRAMS);
if (!from || !to || names.some((name) => !PROGRAMS[name])) {
  console.error(`usage: node scripts/programs/build.mjs <parts> <out> [${Object.keys(PROGRAMS).join(" | ")}]...`);
  process.exit(2);
}
const { bun, parts } = JSON.parse(readFileSync(join(import.meta.dirname, "parts.json"), "utf8"));
const work = mkdtempSync(join(tmpdir(), "novitora-programs-"));

/** Unpacks one of the parts, and gives the file in it that ends like this. */
const unpacked = (name, end) => {
  const part = parts.find((one) => one.name === name);
  const file = join(resolve(from), part.url.split("/").at(-1));
  const sum = `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`;
  if (sum !== part.integrity) throw new Error(`${file} has another checksum than parts.json says`);
  const folder = join(work, name.replace("/", "-"));
  mkdirSync(folder, { recursive: true });
  execFileSync("tar", ["-xzf", file, "-C", folder]);
  const found = readdirSync(folder, { recursive: true }).find((path) => path.endsWith(end));
  if (!found) throw new Error(`${name} holds no file that ends with ${end}`);
  return join(folder, found);
};

/** The licence of everything that somebody gets with a program. */
const licences = () => {
  const { packages } = JSON.parse(readFileSync("package-lock.json", "utf8"));
  // Every build of the keychain package holds the same licence, and only one of them is installed here.
  const mine = Object.keys(packages).filter((path) => path && !packages[path].dev && !/\/keyring-/.test(path));
  const texts = mine.sort().map((path) => {
    const file = readdirSync(path).find((name) => /^licen[cs]e(\.(md|txt))?$/i.test(name));
    if (!file) throw new Error(`${path} has no licence file`);
    return [
      `${path.replace(/^.*node_modules\//, "")} ${packages[path].version}`,
      readFileSync(join(path, file), "utf8"),
    ];
  });
  // What scripts/build.mjs has put into the command counts as a tool in the lock file, so it stands in a list of its own.
  texts.push(["What the command itself is built from", readFileSync("dist/licenses.txt", "utf8")]);
  texts.push([
    "What the keychain package is built from",
    readFileSync(unpacked("@napi-rs/keyring-linux-x64-gnu", "LICENSE.third-party.md"), "utf8"),
  ]);
  texts.push([`Bun ${bun}`, readFileSync(join(import.meta.dirname, "bun-license.md"), "utf8")]);
  const line = "=".repeat(80);
  const first =
    "The novitora program holds the packages below. Its own source, and the script that builds this very program from it,\n" +
    "are at https://github.com/novitora/novitora-cli, so it can also be built with a changed version of any of them.\n";
  return first + texts.map(([title, text]) => `\n${line}\n${title}\n${line}\n\n${text.trim()}\n`).join("");
};

try {
  // The paths of the sources stand in the program, so they are always the same: a folder of its own, seen from inside.
  const app = join(work, "app");
  mkdirSync(app);
  for (const one of ["dist", "node_modules"]) cpSync(one, join(app, one), { recursive: true });
  const host = unpacked("@oven/bun-linux-x64-baseline", "/bun");
  chmodSync(host, 0o755);
  const out = resolve(to);
  const sums = [];
  for (const name of names) {
    const { bun: base, target, keychain } = PROGRAMS[name];
    const isWindows = name.startsWith("windows");
    if (keychain) cpSync(unpacked(`@napi-rs/keyring-${keychain}`, ".node"), join(app, "keychain.node"));
    writeFileSync(
      join(app, "novitora.js"),
      [
        `const asKeychain = "--ask-the-keychain";`,
        `globalThis.novitoraPacked = { asKeychain${keychain ? ', keyring: () => require("./keychain.node")' : ""} };`,
        'if (process.argv[2] === asKeychain) await import("./dist/keychain-program.js");',
        'else await import("./dist/cli.js");',
        "",
      ].join("\n"),
    );
    const file = isWindows ? "novitora.exe" : "novitora";
    const engine = unpacked(`@oven/${base}`, isWindows ? "/bun.exe" : "/bun");
    chmodSync(engine, 0o755);
    execFileSync(
      host,
      [
        "build",
        "--compile",
        "--minify-whitespace",
        `--target=${target}`,
        `--compile-executable-path=${engine}`,
        // Without these it would take settings, and an address for the key, from whatever folder it is started in.
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-bunfig",
        "--no-compile-autoload-tsconfig",
        "--no-compile-autoload-package-json",
        "novitora.js",
        `--outfile=${file}`,
      ],
      { cwd: app, stdio: ["ignore", "ignore", "inherit"], env: { PATH: process.env.PATH, HOME: work, TZ: "UTC" } },
    );
    mkdirSync(join(out, name), { recursive: true });
    cpSync(join(app, file), join(out, name, file));
    rmSync(join(app, file));
    const sum = createHash("sha256")
      .update(readFileSync(join(out, name, file)))
      .digest("hex");
    sums.push(`${sum}  ${name}/${file}\n`);
    console.log(`${name}: ${sum}`);
  }
  const text = licences();
  writeFileSync(join(out, "THIRD-PARTY.txt"), text);
  sums.push(`${createHash("sha256").update(text).digest("hex")}  THIRD-PARTY.txt\n`);
  writeFileSync(join(out, "SHA256SUMS"), sums.join(""));
} finally {
  rmSync(work, { recursive: true, force: true });
}

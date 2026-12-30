// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Asks the keychain of Windows or of a Linux desktop, as a program of its own (see keychain.ts). It reads one JSON object
// from the standard input, `{ ask, service, account, value }`, and prints `{ value }`. Exit code 1: it did not work.
import { createRequire } from "node:module";

interface Entry {
  setPassword: (value: string) => void;
  getPassword: () => string | null;
  deletePassword: () => boolean;
}
type Options = { linux: { store: "secret-service" } };

let text = "";
for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
try {
  const { ask, service, account, value } = JSON.parse(text) as Record<string, string>;
  // Not a plain import: npm leaves the package out on a system that it has no version for.
  // Read here and not through packed(): this program shares no file with the command.
  const keyring = globalThis.novitoraPacked?.keyring?.() ?? createRequire(import.meta.url)("@napi-rs/keyring");
  const { Entry } = keyring as {
    Entry: new (service: string, account: string, options: Options) => Entry;
  };
  // Without this it would fall back on a store in the memory of Linux, and the sign-in were gone after a restart.
  const entry = new Entry(service as string, account as string, { linux: { store: "secret-service" } });
  if (ask === "set") entry.setPassword(value as string);
  if (ask === "delete") entry.deletePassword();
  process.stdout.write(JSON.stringify({ value: ask === "get" || ask === "check" ? entry.getPassword() : null }));
} catch {
  process.exitCode = 1;
}

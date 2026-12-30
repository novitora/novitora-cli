// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { realpathSync } from "node:fs";

// The command line is also one program that needs no Node.js (scripts/programs/build.mjs). There no file of ours lies on
// the disk, so what is a file of its own here is a word on the command line there.

interface Packed {
  /** The first word with which that program starts itself again to ask the keychain. */
  asKeychain: string;
  /** The package that speaks to the keychain, unless the system has a program for it. */
  keyring?: () => unknown;
}
declare global {
  var novitoraPacked: Packed | undefined;
}

/** Set by the program before anything else runs. */
export const packed = (): Packed | undefined => globalThis.novitoraPacked;

/** What `doctor` says when there is a newer one: it comes the way this one came here. */
export const updateOf = (program: string, env: NodeJS.ProcessEnv): string => {
  if (env.NOVITORA_IMAGE) return `Install it with: docker pull ${env.NOVITORA_IMAGE}`;
  let place = program;
  try {
    place = realpathSync(program); // Homebrew starts it through a link
  } catch {
    // Then the name alone has to do.
  }
  if (/[\\/]Cellar[\\/]novitora[\\/]/.test(place)) return "Install it with: brew upgrade novitora/tap/novitora";
  return "Download it at: https://github.com/novitora/novitora-cli/releases/latest";
};

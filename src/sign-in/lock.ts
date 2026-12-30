// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { lock } from "../lock.js";
import { SignInError } from "./errors.js";

const PATIENCE_MS = 60_000;
/** A renewal is over in a moment, so whoever waits for one looks often. */
const LOOK_MS = 100;

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "";
/** On Windows a file that somebody else has open for a moment can be neither replaced nor deleted. */
const isBusy = (error: unknown): boolean =>
  process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(codeOf(error));

export const withPatience = async <T>(work: () => Promise<T>): Promise<T> => {
  for (let tried = 1; ; tried++) {
    try {
      return await work();
    } catch (error) {
      if (!isBusy(error) || tried === 20) throw error;
      await sleep(25 * tried);
    }
  }
};

/** Does `work` while no other program on this machine does work under the same lock. Others wait for it. */
export const withLock = async <T>(path: string, work: () => Promise<T>): Promise<T> => {
  const { signal } = new AbortController();
  const began = performance.now();
  let held: Awaited<ReturnType<typeof lock>>;
  for (;;) {
    try {
      held = await lock(path, signal, LOOK_MS);
    } catch (error) {
      // Who signs out takes the empty folder away, also while somebody waits here.
      if (codeOf(error) === "ENOENT") await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      else if (!isBusy(error)) throw error;
    }
    if (held) break;
    if (performance.now() - began > PATIENCE_MS)
      throw new SignInError(
        `Another novitora command has been busy with this sign-in for a minute (${path}). Try again, or end it.`,
        "sign_in_unreachable",
      );
    await sleep(LOOK_MS * Math.random());
  }
  const { release } = held;
  try {
    return await work();
  } finally {
    // One that stays is that of a program that is gone, so it stops nobody.
    await withPatience(release).catch(() => {});
  }
};

// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { APIConnectionError, APIError } from "@novitora/sdk/node";
import type { Progress } from "./progress.js";
import { SignInError } from "./sign-in/errors.js";
import { duration, moment } from "./words.js";

/** After each of these pauses it asks whether the network is back, and then again after the last one. */
const PROBES_MS = [2_000, 5_000, 10_000, 20_000, 30_000];
/** While others get through, a file whose calls break off again and again has a fault of its own. */
const MOST_BREAKS = 3;
/** A timer stands still while the machine sleeps, so a long pause looks at the clock in between. */
const LOOK_AT_CLOCK_MS = 20_000;

export const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const go = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", go);
      resolve();
    };
    const timer = setTimeout(go, ms);
    signal.addEventListener("abort", go, { once: true });
  });

/** Nobody answered, or something on the way or on the API's side was broken. */
const isBreak = (error: unknown): boolean =>
  error instanceof APIConnectionError ||
  (error instanceof SignInError && error.code === "sign_in_unreachable") ||
  (error instanceof APIError && error.status >= 500 && error.status !== 503);

export interface Patience {
  /** The longest pause that is waited out, in milliseconds. */
  longestPause: number;
  /** How long it waits for a network that is away. */
  longestBreak: number;
}

/**
 * What passes by itself is no failure: a limit that ends at a certain time, and a network that is away for a while. All
 * jobs wait at one door, because each of them would hear the same.
 */
export class Door {
  private shut: Promise<boolean> | undefined;

  constructor(
    /** Any small call, to hear whether the API answers again. */
    private readonly probe: () => Promise<unknown>,
    private readonly patience: Patience,
    private readonly tell: (text: string) => void,
    private readonly progress: Progress,
    private readonly signal: AbortSignal,
  ) {}

  /** True once it has waited for the network for as long as it may. */
  hasGivenUp = false;

  /** Does the work, and does it again after everything that passes by itself. */
  async through<T>(work: () => Promise<T>): Promise<T> {
    for (let breaks = 0; ; ) {
      await this.open();
      try {
        return await work();
      } catch (error) {
        if (isBreak(error) && ++breaks > MOST_BREAKS) throw error;
        if (!(await this.passes(error))) throw error;
      }
    }
  }

  /** Waits until work can begin. */
  private async open(): Promise<void> {
    while (this.shut && !this.signal.aborted) await this.shut;
  }

  /** True when the same work can be tried again now, false when waiting does not help. */
  private async passes(error: unknown): Promise<boolean> {
    if (error instanceof APIError && [429, 503].includes(error.status) && error.retryAfter !== undefined) {
      // "At once" is no pause: it would ask again and again without an end.
      const pause = Math.max(1, error.retryAfter);
      if (pause * 1000 > this.patience.longestPause) return false;
      return this.close(() => this.waitUntil(Date.now() + pause * 1000, error.message));
    }
    // The library has tried it three times by then.
    if (!isBreak(error) || this.patience.longestBreak === 0 || this.hasGivenUp) return false;
    return this.close(() => this.waitForNetwork());
  }

  /** The first one that hears of it shuts the door, and the others wait with it. */
  private async close(wait: () => Promise<boolean>): Promise<boolean> {
    if (!this.shut) {
      this.progress.rest(true);
      this.shut = wait().finally(() => {
        this.shut = undefined;
        this.progress.rest(false);
      });
    }
    return this.shut;
  }

  private async waitUntil(time: number, why: string): Promise<boolean> {
    const left = time - Date.now();
    // Many programs were told the same second.
    const end = time + Math.random() * Math.min(5_000, left / 10);
    this.tell(`${why} It goes on by itself at ${moment(time)}, in ${duration(left)}.`);
    while (Date.now() < end && !this.signal.aborted)
      await sleep(Math.min(LOOK_AT_CLOCK_MS, end - Date.now()), this.signal);
    return !this.signal.aborted;
  }

  private async waitForNetwork(): Promise<boolean> {
    const began = Date.now();
    let who = "The API";
    for (let tried = 0; !this.signal.aborted; tried++) {
      try {
        await this.probe();
        if (tried > 1) this.tell(`${who} answers again.`);
        return true;
      } catch (error) {
        // Whatever else it says, it is there.
        if (!isBreak(error)) return !this.signal.aborted;
        who = error instanceof SignInError ? "The sign-in server" : "The API";
      }
      const pause = PROBES_MS[Math.min(tried, PROBES_MS.length - 1)] as number;
      if (Date.now() - began + pause > this.patience.longestBreak) {
        this.hasGivenUp = true;
        return false;
      }
      if (tried === 1) this.tell(`${who} does not answer. It goes on by itself as soon as it does.`);
      await sleep(pause, this.signal);
    }
    return false;
  }
}

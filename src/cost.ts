// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import type { components } from "@novitora/sdk/node";
import { count } from "./words.js";

type Account = components["schemas"]["Account"];
export type Price = components["schemas"]["Price"];

/** What a job of a tool can cost at most, where that is known before: a price by the page or by the letter has no end. */
export const mostOf = ({ credits, extra_credits, unit, unit_size }: Price, maxRunSeconds: number): number => {
  if (!extra_credits) return credits;
  if (unit !== "run_minute") return Number.POSITIVE_INFINITY;
  return credits + extra_credits * Math.max(0, Math.ceil(maxRunSeconds / 60 / (unit_size ?? 1)) - 1);
};

const WHOSE: Record<string, string> = { key: "This key", app: "This sign-in", person: "You", team: "Your team" };
const WHEN: Record<string, string> = { day: "today", month: "this month" };

/** What there is to spend, and what this key may still spend of it. */
export const meansOf = ({ test, credits, caller }: Account): { text: string; most: number; isTest: boolean } => {
  if (test) return { text: "A test key pays nothing.", most: Number.POSITIVE_INFINITY, isTest: true };
  const parts: string[] = [];
  if (credits.available !== null) parts.push(`You have ${count(credits.available)}.`);
  const left = (cap: (typeof caller.caps)[number]) => Math.max(0, cap.credits - cap.spent);
  const [tightest] = [...caller.caps].sort((a, b) => left(a) - left(b));
  if (tightest) {
    const until = WHEN[tightest.period] ?? `until ${tightest.resets_at}`;
    parts.push(`${WHOSE[tightest.of] ?? "This key"} may spend ${count(left(tightest))} more ${until}.`);
  }
  const most = Math.min(credits.available ?? Number.POSITIVE_INFINITY, tightest ? left(tightest) : Infinity);
  return { text: parts.join(" "), most, isTest: false };
};

/** What a job that runs may cost: it is sent with the job as `max_credits`, and the API never goes past it. */
export interface Hold {
  readonly credits: number;
  /** Gives back what the job did not use. Without a number nobody knows what it cost, so all of it counts as spent. */
  end: (cost?: number) => void;
}

/** The API takes no bigger `max_credits`. */
const MOST_FOR_A_JOB = 100_000;

/**
 * `--max-credits`: what all jobs of a run may cost together. Each one that runs holds back the most it can still cost,
 * so the sum is never passed, however many run at the same time.
 */
export class Budget {
  spent = 0;
  private held = 0;
  private readonly waiting = new Set<() => void>();

  constructor(readonly limit: number) {}

  /**
   * Holds credits for a job that costs `least` or more, and `most` at most. Several share what is left. One that is
   * `alone` had too little of it before: it waits for the others and gets all. Undefined when too little is left.
   */
  async take(
    least: number,
    most: number,
    sharers: () => number,
    isAlone: boolean,
    signal: AbortSignal,
  ): Promise<Hold | undefined> {
    while (!signal.aborted) {
      const free = this.limit - this.spent - this.held;
      const share = isAlone ? free : Math.max(least, Math.floor(free / Math.max(1, sharers())));
      if (free >= Math.max(1, least) && !(isAlone && this.held > 0))
        return this.hold(Math.max(1, Math.min(share, most, MOST_FOR_A_JOB)));
      if (this.held === 0) return undefined;
      await new Promise<void>((resolve) => {
        const go = () => {
          this.waiting.delete(go);
          signal.removeEventListener("abort", go);
          resolve();
        };
        this.waiting.add(go);
        signal.addEventListener("abort", go, { once: true });
      });
    }
    return undefined;
  }

  private hold(credits: number): Hold {
    this.held += credits;
    let isOpen = true;
    return {
      credits,
      end: (cost = credits) => {
        if (!isOpen) return;
        isOpen = false;
        this.held -= credits;
        this.spent += cost;
        for (const go of [...this.waiting]) go();
      },
    };
  }
}

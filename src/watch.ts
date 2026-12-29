// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { infoOf, type Source } from "./inputs.js";

/** How often `--watch` looks, and for how long a file has to stay as it is. In milliseconds. */
export interface Pace {
  look: number;
  still: number;
}
export const PACE: Pace = { look: 2_000, still: 10_000 };
/** Files that have gone are remembered as well: a network drive can be away for a while. But not without end. */
const MOST_GONE = 100_000;

interface Seen {
  size: number;
  changed: number;
  /** When it was first seen like this, by a clock that nobody can set. */
  since: number;
  isTaken: boolean;
}

/** Knows which files have stopped growing. Each is given out once, and again only after it has changed. */
export class Settling {
  private readonly seen = new Map<string, Seen>();

  constructor(private readonly still: number) {}

  /** Those that are ready now. `isBusy`: a file whose job still runs waits for its end. */
  async ready(sources: Source[], isBusy: (path: string) => boolean): Promise<Source[]> {
    const infos = await Promise.all(sources.map(({ path }) => infoOf(path as string)));
    const now = performance.now();
    const ready = sources.filter(({ path = "" }, at) => {
      const info = infos[at];
      if (!info) return false;
      const { size, mtimeMs: changed } = info;
      let one = this.seen.get(path);
      if (one?.size !== size || one.changed !== changed) one = { size, changed, since: now, isTaken: false };
      // The files that are here stand at the end, so that the first ones are those that have gone for the longest time.
      this.seen.delete(path);
      this.seen.set(path, one);
      // An empty one has been made to be filled.
      if (one.isTaken || size === 0 || now - one.since < this.still || isBusy(path)) return false;
      one.isTaken = true;
      return true;
    });
    for (const path of this.seen.keys()) {
      if (this.seen.size <= sources.length + MOST_GONE) break;
      this.seen.delete(path);
    }
    return ready;
  }

  /** Gives a file out once more, after it was still for the same time again. */
  again(path: string): void {
    const one = this.seen.get(path);
    if (one) Object.assign(one, { since: performance.now(), isTaken: false });
  }
}

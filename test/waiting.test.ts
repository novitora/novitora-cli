// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { APIConnectionError, APIError } from "@novitora/sdk/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Source } from "../src/inputs.js";
import { lock } from "../src/lock.js";
import { Door, sleep } from "../src/patience.js";
import type { Progress } from "../src/progress.js";
import { Settling } from "../src/watch.js";

// What waits: for the API, for a file that still grows, and for a lock.

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "novitora-cli-waiting-"));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("the door that all jobs wait at", () => {
  const limit = (seconds: number | undefined, status = 429) =>
    APIError.from(
      status,
      { error: { code: "rate_limited", message: "Too many." } },
      new Headers(seconds === undefined ? {} : { "retry-after": String(seconds) }),
    );
  const away = () => new APIConnectionError("The connection failed.");
  const doorOf = ({
    longestPause = Number.POSITIVE_INFINITY,
    longestBreak = 300_000,
    isBack = (): boolean => true,
  } = {}) => {
    const said: string[] = [];
    const rests: boolean[] = [];
    const stop = new AbortController();
    const probes: number[] = [];
    const probe = async () => {
      probes.push(Date.now());
      if (!isBack()) throw away();
    };
    const progress = { rest: (isResting: boolean) => rests.push(isResting) } as unknown as Progress;
    const door = new Door(probe, { longestPause, longestBreak }, (text) => said.push(text), progress, stop.signal);
    return { door, said, rests, stop, probes };
  };
  /** Fails as often as there are errors, and says when it was tried. */
  const workOf = (...errors: Error[]) => {
    const times: number[] = [];
    const work = async () => {
      times.push(Date.now() - START);
      const error = errors.shift();
      if (error) throw error;
      return "done";
    };
    return { work, times };
  };
  const START = Date.parse("2027-01-01T10:00:00Z");
  beforeEach(() => {
    vi.useFakeTimers({ now: START });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  /** What came of it, without an error that nobody has heard. */
  const settled = async <T>(work: Promise<T>, ms: number) => {
    const all = work.catch((error) => error);
    await vi.advanceTimersByTimeAsync(ms);
    return Promise.race([all, Promise.resolve("still waiting")]);
  };

  it.each([429, 503])("stays shut until the time that a %i names, for everybody", async (status) => {
    const { door, said, rests, probes } = doorOf();
    const first = workOf(limit(60, status));
    const second = workOf();
    const one = settled(door.through(first.work), 70_000);
    await Promise.resolve();
    await Promise.resolve();
    const two = door.through(second.work);
    expect([await one, await two]).toEqual(["done", "done"]);
    // Half of the five seconds in which many programs spread themselves.
    expect(first.times).toEqual([0, 62_500]);
    expect(second.times[0]).toBeGreaterThanOrEqual(60_000);
    expect(said).toEqual([
      expect.stringMatching(/^Too many\. It goes on by itself at \d\d:\d\d, in about 1 minute\.$/),
    ]);
    expect({ rests, probes }).toEqual({ rests: [true, false], probes: [] });
  });

  it.each([429, 503])("waits a second when a %i says to come back at once", async (status) => {
    const { work, times } = workOf(limit(0, status), limit(0, status));
    expect(await settled(doorOf().door.through(work), 3_000)).toBe("done");
    // And half of a tenth of it, as above.
    expect(times).toEqual([0, 1_050, 2_100]);
  });

  it("does not wait for longer than it may, nor when no time is named, nor for anything else", async () => {
    for (const [error, more] of [
      [limit(6), { longestPause: 5_000 }],
      [limit(0), { longestPause: 0, longestBreak: 0 }],
      [limit(undefined), {}],
      [limit(5, 400), {}],
      [new Error("ours"), {}],
      [away(), { longestBreak: 0 }],
    ] as const) {
      const { door, said } = doorOf(more);
      const { work, times } = workOf(error);
      expect(await settled(door.through(work), 1)).toBe(error);
      expect({ tries: times.length, said }).toEqual({ tries: 1, said: [] });
    }
    const { door } = doorOf({ longestPause: 5_000 });
    expect(await settled(door.through(workOf(limit(5)).work), 6_000)).toBe("done");
  });

  it("asks whether the network is back, less and less often, and says so once", async () => {
    let isThere = false;
    const { door, said, probes, rests } = doorOf({ isBack: () => isThere });
    const { work, times } = workOf(away());
    expect(await settled(door.through(work), 40_000)).toBe("still waiting");
    expect(probes.map((time) => time - START)).toEqual([0, 2_000, 7_000, 17_000, 37_000]);
    expect(said).toEqual(["The API does not answer. It goes on by itself as soon as it does."]);
    isThere = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(times).toEqual([0, 67_000]);
    expect(said[1]).toBe("The API answers again.");
    expect(rests).toEqual([true, false]);
  });

  it("says nothing of a break that is over at the second look", async () => {
    let looks = 0;
    const { door, said } = doorOf({ isBack: () => ++looks > 1 });
    expect(await settled(door.through(workOf(away()).work), 3_000)).toBe("done");
    expect(said).toEqual([]);
  });

  it("gives up after its time, and then for everybody", async () => {
    const { door, probes } = doorOf({ longestBreak: 20_000, isBack: () => false });
    const error = away();
    expect(await settled(door.through(workOf(error).work), 60_000)).toBe(error);
    expect({ hasGivenUp: door.hasGivenUp, looks: probes.length }).toEqual({ hasGivenUp: true, looks: 4 });
    const next = away();
    expect(await settled(door.through(workOf(next).work), 1)).toBe(next);
    expect(probes).toHaveLength(4);
  });

  it("does not try one thing for ever whose calls alone break off", async () => {
    for (const [status, tries] of [
      [500, 4],
      [502, 4],
      [503, 1],
      [404, 1],
    ] as const) {
      const errors = Array.from({ length: 9 }, () => APIError.from(status, {}, new Headers()));
      const { work, times } = workOf(...errors);
      expect(await settled(doorOf().door.through(work), 1_000)).toBe(errors[tries - 1] ?? expect.anything());
      expect(times).toHaveLength(tries);
    }
  });

  it("opens at once when somebody stops it", async () => {
    for (const { error, isBack } of [
      { error: limit(3600), isBack: () => true },
      { error: away(), isBack: () => false },
    ]) {
      const { door, stop, rests } = doorOf({ isBack });
      const waiting = settled(door.through(workOf(error).work), 10);
      expect(await waiting).toBe("still waiting");
      stop.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(rests).toEqual([true, false]);
      expect(vi.getTimerCount()).toBe(0);
    }
    await sleep(1_000_000, AbortSignal.abort());
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a file that still grows", () => {
  const sourceOf = (name: string) => ({ path: join(dir, name) }) as Source;
  it("is given out once it was still for a while, and once more when it has changed or is asked for", async () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const settling = new Settling(100);
    const all = ["a", "b", "empty", "gone"].map(sourceOf);
    const [a, b] = all as [Source, Source];
    await writeFile(join(dir, "a"), "a");
    await writeFile(join(dir, "b"), "b");
    await writeFile(join(dir, "empty"), "");
    const look = async (busy: Source[] = []) => {
      const names = (await settling.ready(all, (path) => busy.some((one) => one.path === path))).map(
        ({ path }) => path,
      );
      return names.map((path) => path?.slice(dir.length + 1));
    };
    expect(await look()).toEqual([]);
    now += 99;
    expect(await look()).toEqual([]);
    now += 1;
    expect(await look([b])).toEqual(["a"]);
    // The other one had to wait for its last job, and none is given out twice.
    expect(await look()).toEqual(["b"]);
    now += 1_000;
    expect(await look()).toEqual([]);
    // Of the same size, and with another time.
    await writeFile(join(dir, "a"), "A");
    await utimes(join(dir, "a"), 1_800_000_000, 1_800_000_000);
    expect(await look()).toEqual([]);
    now += 100;
    expect(await look()).toEqual(["a"]);
    settling.again(a.path as string);
    settling.again("nobody knows it");
    now += 99;
    expect(await look()).toEqual([]);
    now += 1;
    expect(await look()).toEqual(["a"]);
  });
});

describe("a lock", () => {
  const { signal } = new AbortController();
  const mine = (more = {}) => JSON.stringify({ id: "x", pid: process.pid, host: hostname(), ...more });

  it("says whose it is, is touched while it is held, and goes with its owner alone", async () => {
    const path = join(dir, "a.lock");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const held = await lock(path, signal);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      pid: process.pid,
      host: hostname(),
    });
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    await utimes(path, 1, 1);
    await vi.advanceTimersByTimeAsync(4_000);
    await vi.waitFor(async () => expect((await stat(path)).mtimeMs).toBeGreaterThan(1_000_000));
    expect(await held?.isOwn()).toBe(true);
    await writeFile(path, mine());
    expect(await held?.isOwn()).toBe(false);
    await utimes(path, 1, 1);
    await vi.advanceTimersByTimeAsync(4_000);
    await held?.release();
    expect((await stat(path)).mtimeMs).toBe(1_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("of another machine is taken only when nobody has touched it for 13 seconds", async () => {
    const path = join(dir, "b.lock");
    await writeFile(path, mine({ host: "elsewhere" }));
    const began = performance.now();
    let at = 2;
    let touched = Promise.resolve();
    const touching = setInterval(() => {
      touched = touched.then(() => utimes(path, at, at++).catch(() => {}));
    }, 300);
    try {
      expect(await lock(path, signal)).toBeUndefined();
    } finally {
      clearInterval(touching);
      await touched;
    }
    expect(performance.now() - began).toBeLessThan(10_000);
    const alone = performance.now();
    const second = await lock(path, signal);
    // A timer can be some milliseconds early, 26 times.
    expect(performance.now() - alone).toBeGreaterThan(12_800);
    expect(await second?.isOwn()).toBe(true);
    await second?.release();
    expect(await readdir(dir)).toEqual([]);
  }, 40_000);
});

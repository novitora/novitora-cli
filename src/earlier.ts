// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { AuthenticationError, hasEnded, type Job, type Novitora, PermissionDeniedError } from "@novitora/sdk/node";
import { infoOf, keyOf, pathsOf } from "./inputs.js";
import type { Task } from "./plan.js";
import { stemOf } from "./results.js";

/** What the API knows of a piece of work. */
export interface Known {
  /** The newest job that made it. */
  made?: Job;
  /** The newest one that has not ended. */
  open?: Job;
}

const DAY_MS = 24 * 60 * 60_000;
/** A job waits for three days at most, and its files are kept for one. A record is kept for 90. */
const OPEN_FOR_MS = 4 * DAY_MS;
const RECORDS_FOR_MS = 91 * DAY_MS;
/** So few are asked for one by one. */
const FEW = 10;

/** Does the work for every item, a few at the same time. */
export const inLanes = async <T>(items: T[], lanes: number, work: (item: T) => Promise<void>): Promise<void> => {
  const left = items.values();
  const lane = async () => {
    for (const item of left) await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(lanes, items.length) }, lane));
};

/**
 * Finds the jobs with these references. The list of jobs has a hundred on a page, so for a big folder it is read from
 * its beginning, as long as that takes less calls than asking for each. `oldest`: when the first of them can have begun.
 */
export const jobsNamed = async (
  names: ReadonlySet<string>,
  { oldest, tool, lanes, isNeeded }: { oldest: number; tool: string; lanes: number; isNeeded?: boolean },
  { client, signal }: { client: Novitora; signal: AbortSignal },
  through: <T>(work: () => Promise<T>) => Promise<T>,
): Promise<Map<string, Known>> => {
  const known = new Map<string, Known>();
  const missing = new Set(names);
  const note = (job: Job): void => {
    if (!job.reference || !names.has(job.reference)) return;
    const one = known.get(job.reference) ?? {};
    if (job.status === "succeeded") {
      one.made ??= job;
      missing.delete(job.reference);
    } else if (!hasEnded(job)) one.open ??= job;
    known.set(job.reference, one);
  };
  /** True when the list was read to its end, so that what is missing is not there. */
  const readList = async (): Promise<boolean> => {
    const since = Math.max(Date.now() - RECORDS_FOR_MS, Math.min(oldest, Date.now() - OPEN_FOR_MS));
    const created_after = `${new Date(since).toISOString().slice(0, 19)}Z`;
    let left = 100 * Math.ceil(names.size / FEW);
    for await (const job of client.jobs.list({ tool, created_after, limit: 100 }, { signal })) {
      if (missing.size === 0) return true;
      if (left-- === 0) return false;
      note(job as Job);
    }
    return true;
  };
  const readOne = async (reference: string): Promise<void> => {
    for await (const job of client.jobs.list({ reference, limit: 20 }, { signal })) {
      note(job as Job);
      if (!missing.has(reference)) return;
    }
  };
  try {
    if (names.size > FEW && (await through(readList))) return known;
    await inLanes([...missing], lanes, (reference) => through(() => readOne(reference)));
  } catch (error) {
    // A key that may not read. Then a start says what is there already, and also what is wrong with a wrong key.
    const isFine = error instanceof PermissionDeniedError || (error instanceof AuthenticationError && !isNeeded);
    if (!isFine) throw error;
  }
  return known;
};

/** The names in a folder as `keyOf`, in order, so that those with one beginning lie beside each other. */
const namesIn = async (folder: string): Promise<string[]> => (await readdir(folder).catch(() => [])).map(keyOf).sort();

const firstFrom = (names: string[], start: string): number => {
  let low = 0;
  let high = names.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((names[middle] as string) < start) low = middle + 1;
    else high = middle;
  }
  return low;
};

/** The jobs whose results can be here already, by the names of the files. In a first run there are none. */
export const thoseMaybeHere = async (tasks: Task[]): Promise<Set<Task>> => {
  const folders = new Map<string, string[]>();
  const found = new Set<Task>();
  for (const task of tasks) {
    const { file, folder, name } = task.place;
    if (file) {
      if (await infoOf(file)) found.add(task);
      continue;
    }
    const names = folders.get(folder) ?? (await namesIn(folder));
    folders.set(folder, names);
    const own = pathsOf(task.files.map(([, one]) => one));
    // Only the beginning: the end of a very long name is cut off in the result. Other names come from the API.
    const start = name ? keyOf(stemOf(name.input)).slice(0, 50) : "";
    for (let at = firstFrom(names, start); names[at]?.startsWith(start); at++) {
      if (own.has(keyOf(join(folder, names[at] as string)))) continue;
      found.add(task);
      break;
    }
  }
  return found;
};

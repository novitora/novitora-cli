// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHash, randomUUID } from "node:crypto";
import { readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

/** Whoever holds a lock touches it this often, so that others see that it is alive. */
const BEAT_MS = 4_000;
/** A lock that nobody has touched for so long was left by a program that was killed. */
const DEAD_AFTER_MS = 13_000;

interface Owner {
  id: string;
  pid: number;
  host: string;
}

const ownerOf = async (path: string): Promise<Owner | undefined> => {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Owner;
  } catch {
    return undefined;
  }
};

const runs = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // It is there, and belongs to somebody else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

interface Mark {
  owner: Owner | undefined;
  /** Whose lock it is, and when it was touched last. */
  text: string;
}
/** Undefined when there is no lock. */
const markOf = async (path: string): Promise<Mark | undefined> => {
  const touched = (await stat(path).catch(() => undefined))?.mtimeMs;
  const owner = await ownerOf(path);
  return touched === undefined ? undefined : { owner, text: `${owner?.id} ${touched}` };
};

/** Undefined when it is not from this machine, so that nobody here knows whether its program still runs. */
const runsHere = ({ owner }: Mark): boolean | undefined =>
  owner && owner.host === hostname() ? runs(owner.pid) : undefined;

/** Removes a lock when it is still the one that was looked at. */
const removeSame = async (path: string, mark: Mark | undefined): Promise<void> => {
  if ((await markOf(path))?.text === mark?.text) await rm(path, { force: true });
};

/** Watches a lock for a while. It is alive when somebody touches it, whatever the clocks of the two machines say. */
const stateOf = async (
  path: string,
  mark: Mark | undefined,
  signal: AbortSignal,
  look: number,
): Promise<"alive" | "dead" | "gone"> => {
  if (mark && runsHere(mark) === false) return "dead";
  for (let waited = 0; waited < DEAD_AFTER_MS; waited += look) {
    const now = await markOf(path);
    if (!now) return "gone";
    if (now.text !== mark?.text) return "alive";
    await sleep(look, undefined, { signal });
  }
  return "dead";
};

/** Holds a place for one program at a time. Undefined when another one has it. */
export const lock = async (
  path: string,
  signal: AbortSignal,
  /** Milliseconds between two looks at the lock of somebody else. */
  look = 500,
): Promise<{ isOwn: () => Promise<boolean>; release: () => Promise<void> } | undefined> => {
  const own: Owner = { id: randomUUID(), pid: process.pid, host: hostname() };
  const isOwn = async () => (await ownerOf(path))?.id === own.id;
  /** False when the file is there already. Only one program can make it. */
  const make = async (file: string): Promise<boolean> => {
    try {
      await writeFile(file, JSON.stringify(own), { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  };
  /**
   * Removes a dead lock. Whoever does it holds a claim to exactly that lock meanwhile, named after it: a lock never comes
   * back, so a slow program can remove neither the new lock of a quick one nor its claim. A dead claim goes the same way,
   * one step deeper, so that no claim is ever to itself.
   */
  const clear = async (file: string, dead: Mark | undefined, depth = 0): Promise<void> => {
    const about = `${depth} ${dead?.text}`;
    const claim = `${path}.${createHash("sha256").update(about).digest("hex").slice(0, 16)}`;
    if (await make(claim)) {
      try {
        await removeSame(file, dead);
      } finally {
        if ((await ownerOf(claim))?.id === own.id) await rm(claim, { force: true });
      }
      return;
    }
    // Somebody else is at it. A program of this machine that still runs keeps it, however slow it is.
    const other = await markOf(claim);
    if (other && !runsHere(other) && (await stateOf(claim, other, signal, look)) === "dead")
      await clear(claim, other, depth + 1);
  };
  for (let tried = 0; !(await make(path)); tried++) {
    const mark = await markOf(path);
    const state = await stateOf(path, mark, signal, look);
    if (state === "alive" || tried > 2) return undefined;
    if (state === "dead") await clear(path, mark);
  }
  const beat = setInterval(async () => {
    const now = new Date();
    if (await isOwn()) await utimes(path, now, now).catch(() => {});
  }, BEAT_MS);
  beat.unref();
  return {
    /** False after a sleep of the machine in which somebody else has taken over. */
    isOwn,
    release: async () => {
      clearInterval(beat);
      if (await isOwn()) await rm(path, { force: true });
    },
  };
};

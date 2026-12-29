// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { randomBytes, scryptSync } from "node:crypto";
import { createReadStream } from "node:fs";
import { type FileHandle, open, rm, truncate } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { infoOf, keyOf, UsageError } from "./inputs.js";
import { lock } from "./lock.js";
import { plural } from "./words.js";

/** A file that went into a job. What it is, is its name and its bytes. */
export interface RecordedInput {
  path: string;
  /** Its field, when it is not the main one, such as `subtitles`. */
  field?: string;
  name: string;
  sha256: string;
}

/** One line of a record: one job that has ended. */
export interface Line {
  at: string;
  inputs: RecordedInput[];
  tool: string;
  /** A fingerprint: equal options have the same one, and nobody can read them out of it. */
  options: string;
  status: string;
  outputs: { path: string; size: number }[];
  /** What a tool found that makes no files. */
  data?: unknown;
  job_id: string | null;
  credits: number | null;
  warnings: unknown[];
  error: { code: string | null; message: string } | null;
}

/** The first line. It says what the file is, and has what the fingerprints are mixed with. */
interface Head {
  novitora_record: 1;
  salt: string;
}

const HEAD = '{"novitora_record":1,';

const parsed = (text: string): Partial<Line & Head> | undefined => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** How far the whole lines of a file go, and what stands behind them. Undefined when there is no file. */
const endOf = async (path: string): Promise<{ whole: number; half: string } | undefined> => {
  const file = await open(path, "r").catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw new UsageError(`${path} cannot be read: ${error.message}`);
  });
  if (!file) return undefined;
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new UsageError(`${path} is not a file, so no record can be kept there.`);
    const { size } = info;
    let half = Buffer.alloc(0);
    for (let at = size; at > 0; ) {
      const from = Math.max(0, at - 65_536);
      const { buffer } = await file.read(Buffer.alloc(at - from), 0, at - from, from);
      const last = buffer.lastIndexOf(10);
      half = Buffer.concat([buffer.subarray(last + 1), half]);
      if (last >= 0) break;
      at = from;
      // No line of ours is so long: this is another file.
      if (half.length > 2 ** 26) break;
    }
    return { whole: size - half.length, half: half.toString() };
  } finally {
    await file.close();
  }
};

/** What a line stands for, whatever folder and key it was done with. */
const workOf = ({ tool, options, inputs }: Pick<Line, "tool" | "options" | "inputs">): string =>
  JSON.stringify([tool, options, ...inputs.map(({ field, name, sha256 }) => [field ?? "", name, sha256])]);

/** Two equal files with one name in two folders are the same work, and each of them gets its result. */
const placeOf = ({ inputs }: Pick<Line, "inputs">): string => keyOf(inputs.map(({ path }) => path).join("\n"));

/** Links can open a file, so none is written down. */
export const withoutLinks = <T>(what: T): T =>
  JSON.parse(JSON.stringify(what), (_, value) =>
    typeof value === "string" ? value.replace(/https?:\/\/[^\s"]+/gi, "a link") : value,
  );

/** What is done already, in this run and, with a file, in those before it. */
export class RunRecord {
  private readonly done = new Map<string, Map<string, Line>>();
  private salt = randomBytes(16).toString("hex");
  private file: FileHandle | undefined;
  private writing: Promise<unknown> = Promise.resolve();
  private held: Awaited<ReturnType<typeof lock>>;
  /** This run made the file, and no line stands in it yet. */
  private isEmpty = false;
  private readonly fingerprints = new Map<string, string>();

  private constructor(readonly path: string | undefined) {}

  /** One that is kept only as long as the program runs. */
  static inMemory(): RunRecord {
    return new RunRecord(undefined);
  }

  /** Reads what earlier runs wrote. With `isReader` nothing is written, and another run may use it meanwhile. */
  static async open(
    path: string,
    { isReader, warn, signal }: { isReader: boolean; warn: (text: string) => void; signal: AbortSignal },
  ): Promise<RunRecord> {
    const record = new RunRecord(path);
    if (!isReader) {
      record.held = await lock(`${path}.lock`, signal).catch((error) => {
        if (signal.aborted) throw error;
        throw new UsageError(`No record can be kept at ${path}: ${(error as Error).message}`);
      });
      if (!record.held)
        throw new UsageError(`Another run is using ${path}. Wait for its end, or give this one a record of its own.`);
    }
    try {
      await record.read(path, isReader, warn);
      return record;
    } catch (error) {
      await record.close();
      throw error;
    }
  }

  private async read(path: string, isReader: boolean, warn: (text: string) => void): Promise<void> {
    const end = await endOf(path);
    let isFirst = true;
    let broken = 0;
    if (end && end.whole > 0) {
      // Half a line at the end is left out: a hard stop loses the last one at most.
      const input = createReadStream(path, { end: end.whole - 1 });
      for await (const text of createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY })) {
        const line = parsed(text);
        if (isFirst) {
          if (line?.novitora_record !== 1 || typeof line.salt !== "string")
            throw new UsageError(`${path} is not a record of this command, so nothing is written into it.`);
          this.salt = line.salt;
          isFirst = false;
        } else if (
          Array.isArray(line?.inputs) &&
          Array.isArray(line.outputs) &&
          line.tool &&
          typeof line.options === "string"
        )
          this.keep(line as Line);
        else broken++;
      }
    }
    if (isFirst && end?.half && !HEAD.startsWith(end.half.slice(0, HEAD.length)))
      throw new UsageError(`${path} is not a record of this command, so nothing is written into it.`);
    if (end?.half && !isReader && !isFirst)
      warn(`The last line of ${path} is not whole, as after a hard stop, so it does not count.`);
    if (broken > 0)
      warn(
        `${plural(broken, "line")} of ${path} cannot be read, so ${broken === 1 ? "it does" : "they do"} not count.`,
      );
    if (isReader) return;
    try {
      if (end?.half) await truncate(path, end.whole);
      this.file = await open(path, "a", 0o600);
      this.isEmpty = !end;
      if (isFirst) await this.add(`${HEAD}"salt":"${this.salt}"}\n`);
    } catch (error) {
      throw new UsageError(`No record can be kept at ${path}: ${(error as Error).message}`);
    }
  }

  /** The fingerprint of options. It is slow on purpose: one of them can be a password, and somebody could try them all. */
  fingerprintOf(options: string): string {
    const known = this.fingerprints.get(options);
    if (known) return known;
    const made = scryptSync(options, this.salt, 24, { N: 2 ** 15, r: 8, p: 1, maxmem: 2 ** 26 }).toString("hex");
    this.fingerprints.set(options, made);
    return made;
  }

  private keep(line: Line): void {
    if (line.status !== "succeeded") return;
    const work = workOf(line);
    const places = this.done.get(work) ?? new Map<string, Line>();
    places.set(placeOf(line), line);
    this.done.set(work, places);
  }

  /**
   * The lines of what is done, in the order of what is asked. Equal work in several places counts as often as it was
   * done: first where it was done, then for files that were moved, so that one of the old ones is gone. While all are
   * still there, these are copies and get a result of their own. With `isAnywhere` the results are copied to where this
   * run wants them, so it does not matter whether the old files are still there.
   */
  async linesOf(
    asked: (Pick<Line, "tool" | "options" | "inputs"> | undefined)[],
    { isAnywhere = false } = {},
  ): Promise<(Line | undefined)[]> {
    const used = new Set<Line>();
    const take = (line: Line | undefined): Line | undefined => {
      if (!line || used.has(line)) return undefined;
      used.add(line);
      return line;
    };
    const found = asked.map((one) => one && take(this.done.get(workOf(one))?.get(placeOf(one))));
    // What only this run knows is asked of the API, which gives the same job for a moved file.
    if (!this.path) return found;
    const looks = new Map<Line, Promise<boolean>>();
    const look = async ({ inputs }: Line): Promise<boolean> => {
      // What came through a pipe, or has only an id, lies nowhere.
      const infos = await Promise.all(inputs.flatMap(({ path }) => (isAbsolute(path) ? infoOf(path) : [])));
      return infos.length === 0 || !infos.every(Boolean);
    };
    const isMoved = (line: Line): Promise<boolean> => {
      const known = looks.get(line) ?? look(line);
      looks.set(line, known);
      return known;
    };
    for (const [at, one] of asked.entries()) {
      if (found[at] || !one) continue;
      for (const other of this.done.get(workOf(one))?.values() ?? [])
        if (!used.has(other) && (isAnywhere || (await isMoved(other)))) {
          found[at] = take(other);
          break;
        }
    }
    return found;
  }

  /** Writes a line as soon as a job has ended. It is on the disk when this comes back. */
  async write(given: Line): Promise<void> {
    const { inputs, warnings, error } = given;
    const line = { ...given, ...withoutLinks({ inputs, warnings, error }) };
    this.keep(line);
    if (!this.file) return;
    if (this.held && !(await this.held.isOwn()))
      throw new Error(`Another run has taken ${this.path}, so nothing more is written into it.`);
    this.isEmpty = false;
    await this.add(`${JSON.stringify(line)}\n`);
  }

  /** One after the other, each line whole. */
  private add(text: string): Promise<void> {
    const own = this.writing.then(async () => {
      await this.file?.appendFile(text);
      await this.file?.datasync();
    });
    this.writing = own.catch(() => {});
    return own;
  }

  async close(): Promise<void> {
    await this.writing;
    await this.file?.close();
    this.file = undefined;
    // A command that was wrong leaves nothing behind.
    if (this.isEmpty && this.path && (await this.held?.isOwn())) await rm(this.path, { force: true });
    await this.held?.release();
  }
}

// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHash, scryptSync } from "node:crypto";
import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthenticationError, type Job, type Novitora, PermissionDeniedError } from "@novitora/sdk/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inLanes, jobsNamed } from "../src/earlier.js";
import { type Line, RunRecord, withoutLinks } from "../src/record.js";

// What a run knows of the ones before it: from its own record, and from the jobs that the API lists.

let dir: string;
let path: string;
const { signal } = new AbortController();
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "novitora-cli-record-"));
  path = join(dir, "run.jsonl");
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

const opened = async (isReader = false) => {
  const said: string[] = [];
  const record = await RunRecord.open(path, { isReader, warn: (text) => said.push(text), signal });
  return { record, said };
};
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const lineOf = (name: string, more: Partial<Line> = {}): Line => ({
  at: "2027-01-01T00:00:00Z",
  inputs: [{ path: join(dir, name), name, sha256: sha(name) }],
  tool: "convert",
  options: "same",
  status: "succeeded",
  outputs: [],
  job_id: `job_${name}`,
  credits: 1,
  warnings: [],
  error: null,
  ...more,
});
/** Asks a record that is opened anew. */
const known = async (asked: Line[], more?: { isAnywhere: boolean }) => {
  const { record, said } = await opened(true);
  const lines = await record.linesOf(asked, more);
  await record.close();
  return { jobs: lines.map((one) => one?.job_id), said };
};

describe("a record", () => {
  it("stays small and whole: a line for each job, and nothing when there was none", async () => {
    const { record } = await opened();
    expect((await readdir(dir)).sort()).toEqual(["run.jsonl", "run.jsonl.lock"]);
    await record.close();
    expect(await readdir(dir)).toEqual([]);
    const { record: second } = await opened();
    await Promise.all(["a", "b", "c"].map((name) => second.write(lineOf(name))));
    await second.close();
    expect(await readdir(dir)).toEqual(["run.jsonl"]);
    const [head, ...lines] = (await readFile(path, "utf8")).split("\n");
    expect(head).toMatch(/^\{"novitora_record":1,"salt":"[0-9a-f]{32}"\}$/);
    expect(lines.pop()).toBe("");
    expect(lines.map((one) => JSON.parse(one).job_id).sort()).toEqual(["job_a", "job_b", "job_c"]);
    expect(await known([lineOf("c"), lineOf("x"), lineOf("a")])).toEqual({
      jobs: ["job_c", undefined, "job_a"],
      said: [],
    });
  });

  it("mixes the options with a salt of its own, slowly", async () => {
    const { record } = await opened();
    await record.write(lineOf("a"));
    const made = record.fingerprintOf("password");
    expect(record.fingerprintOf("password")).toBe(made);
    expect(record.fingerprintOf("Password")).not.toBe(made);
    await record.close();
    const { salt } = JSON.parse((await readFile(path, "utf8")).split("\n")[0] as string);
    const slow = { N: 2 ** 15, r: 8, p: 1, maxmem: 2 ** 26 };
    expect(made).toBe(scryptSync("password", salt, 24, slow).toString("hex"));
    expect(RunRecord.inMemory().fingerprintOf("password")).not.toBe(made);
  });

  it("gets over half a line of any length, and over very long ones", async () => {
    const { record } = await opened();
    await record.write(lineOf("long", { data: "x".repeat(200_000) }));
    await record.write(lineOf("b"));
    await record.close();
    const whole = await readFile(path, "utf8");
    for (const half of ['{"at":"2027', `{"at":"${"y".repeat(65_536 * 2)}`]) {
      await writeFile(path, whole + half);
      // Who only reads says nothing and changes nothing.
      expect(await known([lineOf("long"), lineOf("b")])).toEqual({ jobs: ["job_long", "job_b"], said: [] });
      expect(await readFile(path, "utf8")).toBe(whole + half);
      const { record: next, said } = await opened();
      expect(said).toEqual([`The last line of ${path} is not whole, as after a hard stop, so it does not count.`]);
      await next.close();
      expect(await readFile(path, "utf8")).toBe(whole);
    }
  });

  it("leaves out lines that are none, and says how many", async () => {
    const { record } = await opened();
    await record.write(lineOf("a"));
    await record.close();
    const { options: _, ...noOptions } = lineOf("b");
    await appendFile(path, `${JSON.stringify(noOptions)}\n`);
    expect(await known([lineOf("a"), lineOf("b")])).toEqual({
      jobs: ["job_a", undefined],
      said: [`1 line of ${path} cannot be read, so it does not count.`],
    });
    await appendFile(path, `${JSON.stringify({ ...lineOf("b"), outputs: null })}\n{}\n`);
    expect((await known([lineOf("a")])).said).toEqual([`3 lines of ${path} cannot be read, so they do not count.`]);
  });

  it("is only a file that begins like one", async () => {
    const why = `${path} is not a record of this command, so nothing is written into it.`;
    for (const text of ['{"novitora_record":1}\n', '{"novitora_record":2,"salt":"a"}\n', "{}\n", "x", '"salt"']) {
      await writeFile(path, text);
      await expect(opened(), text).rejects.toThrow(why);
      expect(await readFile(path, "utf8")).toBe(text);
      expect(await readdir(dir)).toEqual(["run.jsonl"]);
    }
  });

  it("is not written by two: whoever lost it stops", async () => {
    const { record } = await opened();
    await record.write(lineOf("a"));
    await expect(opened()).rejects.toThrow(`Another run is using ${path}. Wait for its end`);
    const before = await readFile(path, "utf8");
    await writeFile(`${path}.lock`, JSON.stringify({ id: "another", pid: process.pid, host: "elsewhere" }));
    await expect(record.write(lineOf("b"))).rejects.toThrow(`Another run has taken ${path}`);
    await record.close();
    expect(await readFile(path, "utf8")).toBe(before);
  });

  it("gives each line once: where it was done, then to a file that was moved, never to a copy", async () => {
    const same = (name: string, folder: string, more = {}) => ({
      ...lineOf(name, { job_id: folder }),
      inputs: [{ path: join(dir, folder, name), name, sha256: sha(name), ...more }],
    });
    const { record } = await opened();
    await record.write(same("a", "one"));
    await record.write(same("a", "two"));
    await record.write(lineOf("failed", { status: "failed" }));
    await record.close();
    // Neither of the old files is there any more.
    const asked = [same("a", "new"), same("a", "two"), same("a", "newer"), lineOf("failed")];
    expect((await known(asked)).jobs).toEqual(["one", "two", undefined, undefined]);
    // The name of a field is a part of the work.
    expect((await known([same("a", "one", { field: "subtitles" })])).jobs).toEqual([undefined]);
    const { record: more } = await opened();
    await writeFile(join(dir, "here"), "here");
    await more.write(lineOf("here"));
    await more.write({ ...lineOf("id"), inputs: [{ path: "file_1", name: "file_1", sha256: "" }] });
    await more.close();
    const copy = { ...lineOf("here"), inputs: [{ path: join(dir, "copy"), name: "here", sha256: sha("here") }] };
    expect((await known([copy])).jobs).toEqual([undefined]);
    expect((await known([copy], { isAnywhere: true })).jobs).toEqual(["job_here"]);
    // What has only an id lies nowhere, so its line is free for another place.
    const other = { ...lineOf("id"), inputs: [{ path: "other", name: "file_1", sha256: "" }] };
    expect((await known([other])).jobs).toEqual(["job_id"]);
  });

  it("writes no link", () => {
    const text = 'at http://a.test/x?y=1 and HTTPS://b.test/z, "https://c.test"';
    expect(withoutLinks({ text, list: [text], count: 1, none: null })).toEqual({
      text: 'at a link and a link "a link"',
      list: ['at a link and a link "a link"'],
      count: 1,
      none: null,
    });
  });
});

describe("the jobs that the API lists", () => {
  type Query = Record<string, unknown>;
  const NOW = Date.parse("2027-01-01T00:00:00.500Z");
  const jobOf = (id: string, reference: string | null, status = "succeeded") => ({ id, reference, status }) as Job;
  /** A client that has these jobs, the newest one first, and counts how many of them were read. */
  const clientOf = (jobs: Job[], error?: Error) => {
    const asked: { query: Query; options: unknown; read: number }[] = [];
    const list = (query: Query, options: unknown) => {
      const call = { query, options, read: 0 };
      asked.push(call);
      return (async function* () {
        if (error) throw error;
        for (const job of jobs) {
          if (query.reference !== undefined && job.reference !== query.reference) continue;
          call.read++;
          yield job;
        }
      })();
    };
    return { asked, client: { jobs: { list } } as unknown as Novitora };
  };
  const named = (count: number) => Array.from({ length: count }, (_, at) => `name-${at}`);
  const ask = async (
    names: string[],
    jobs: Job[],
    more: { oldest?: number; isNeeded?: boolean; error?: Error } = {},
  ) => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const { asked, client } = clientOf(jobs, more.error);
    const about = { oldest: more.oldest ?? NOW, tool: "convert", lanes: 4, isNeeded: more.isNeeded ?? false };
    const found = await jobsNamed(new Set(names), about, { client, signal }, (work) => work());
    return { found, asked };
  };

  it("are asked for one by one while they are few", async () => {
    const jobs = [
      jobOf("5", "name-0", "running"),
      jobOf("4", "name-0", "queued"),
      jobOf("3", "name-0", "failed"),
      jobOf("2", "name-0"),
      jobOf("1", "name-0"),
    ];
    const { found, asked } = await ask(named(10), jobs);
    expect(found.get("name-0")).toEqual({ made: jobs[3], open: jobs[0] });
    expect(found.size).toBe(1);
    expect(asked.map(({ query }) => query)).toEqual(named(10).map((reference) => ({ reference, limit: 20 })));
    expect(asked.every(({ options }) => (options as { signal: AbortSignal }).signal === signal)).toBe(true);
    // Nothing older than the newest result matters.
    expect(asked[0]?.read).toBe(4);
  });

  it("are read from the list when they are many, until all are found", async () => {
    const names = named(12);
    const others = [jobOf("x", null), jobOf("y", "somebody"), ...Array.from({ length: 50 }, () => jobOf("z", null))];
    const jobs = [...others.slice(0, 2), ...names.map((name) => jobOf(name, name)), ...others.slice(2)];
    const { found, asked } = await ask(names, jobs);
    expect([...found.keys()]).toEqual(names);
    expect(asked).toEqual([
      { query: { tool: "convert", created_after: "2026-12-28T00:00:00Z", limit: 100 }, options: { signal }, read: 15 },
    ]);
  });

  it("are not asked for again when the list was read to its end", async () => {
    const { found, asked } = await ask(named(11), [jobOf("1", "name-3")], { oldest: 0 });
    expect([...found.keys()]).toEqual(["name-3"]);
    expect(asked.map(({ query }) => query)).toEqual([
      // A record is kept for 90 days.
      { tool: "convert", created_after: "2026-10-02T00:00:00Z", limit: 100 },
    ]);
  });

  it("are asked for one by one after all when the list is much longer", async () => {
    const jobs = [jobOf("1", "name-0"), ...Array.from({ length: 300 }, () => jobOf("z", null)), jobOf("2", "name-1")];
    const { found, asked } = await ask(named(11), jobs);
    expect([...found.keys()].sort()).toEqual(["name-0", "name-1"]);
    // Twice a hundred, for eleven names, and one to see that there are more.
    expect(asked[0]?.read).toBe(201);
    expect(asked.slice(1).map(({ query }) => query.reference)).toEqual(named(11).slice(1));
  });

  it("are not needed: a key that may not read them is no mistake yet", async () => {
    const error = new PermissionDeniedError(403, {}, new Headers());
    expect((await ask(["a"], [], { error, isNeeded: true })).found.size).toBe(0);
    const wrong = new AuthenticationError(401, {}, new Headers());
    expect((await ask(["a"], [], { error: wrong })).found.size).toBe(0);
    await expect(ask(["a"], [], { error: wrong, isNeeded: true })).rejects.toBe(wrong);
    const other = new Error("something else");
    await expect(ask(["a"], [], { error: other })).rejects.toBe(other);
  });

  it("are asked for a few at the same time", async () => {
    let running = 0;
    let most = 0;
    const done: number[] = [];
    await inLanes([1, 2, 3, 4, 5], 2, async (item) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running--;
      done.push(item);
    });
    expect({ most, done: done.sort() }).toEqual({ most: 2, done: [1, 2, 3, 4, 5] });
  });
});

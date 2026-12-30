// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHash } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Budget } from "../src/cost.js";
import { EXIT_FAILED, EXIT_NOT_READY, EXIT_OK, EXIT_REFUSED, EXIT_STOPPED, EXIT_USAGE, run } from "../src/index.js";
import { lock } from "../src/lock.js";
import { Progress } from "../src/progress.js";
import { RunRecord } from "../src/record.js";
import { Api } from "./api.js";

// What a folder of thousands of files needs: its price, a limit, how far it is, a record, and new files.

const KEY = "nvt_live_eu_topsecret";
let dir: string;
let api: Api;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "novitora-cli-folder-")));
  api = new Api();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

interface Around {
  key?: string;
  signal?: AbortSignal;
  /** How wide the terminal is. */
  width?: number;
  env?: Record<string, string>;
}
const cli = async (line: string | string[], { key = KEY, signal, width, env }: Around = {}) => {
  let out = "";
  let err = "";
  const exit = await run(typeof line === "string" ? line.split(" ") : line, {
    client: { fetch: api.fetch as typeof fetch },
    io: {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      width: () => width,
    },
    env: { NOVITORA_API_KEY: key, NOVITORA_BASE_URL: "https://api.test", ...env },
    cwd: dir,
    pace: { look: 20, still: 120 },
    ...(signal ? { signal } : {}),
  });
  const plain = (text: string) => text.replace(/\\\\?/g, "/").replaceAll(`${dir.replaceAll(sep, "/")}/`, "");
  return { exit, out: plain(out), err: plain(err) };
};
const put = async (names: string[], content?: string) => {
  for (const name of names) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), content ?? `about ${name}`);
  }
};
/** Does it by a clock that runs a hundred times as fast. */
const fast = async <T>(work: () => Promise<T>): Promise<T> => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let isOver = false;
  const all = work().finally(() => {
    isOver = true;
  });
  while (!isOver) {
    await vi.advanceTimersByTimeAsync(500);
    await sleep(5);
  }
  vi.useRealTimers();
  return all;
};
const lines = (text: string) => text.split("\n").filter(Boolean).sort();
const sent = () => api.starts.map(({ files }) => files[0]?.[1]).sort();
const record = async () =>
  lines(await readFile(join(dir, "run.jsonl"), "utf8"))
    .map((one) => JSON.parse(one))
    .filter((one) => one.inputs);

describe("what it will cost", () => {
  it("says it in one line before the first upload, and what there is to spend", async () => {
    await put(["in/a.docx", "in/b.md", "in/sub/c.docx"], "x".repeat(2048));
    const spent = { of: "app", period: "month", credits: 1000, spent: 188, resets_at: "2027-01-01T00:00:00Z" };
    api.account = { test: false, credits: { available: 20_000, held: 0 }, caller: { caps: [spent] } };
    let before = 0;
    api.onStart = () => {
      before ||= api.requests.findIndex(({ url }) => url.pathname === "/v1/account");
      return undefined;
    };
    const { err } = await cli("convert in --to pdf --out out");
    // `md` costs two credits, and is asked for once.
    expect(err).toBe(
      "novitora: 3 files, 6 KB. At least 4 credits. You have 20,000. This sign-in may spend 812 more this month.\n",
    );
    expect(before).toBeGreaterThan(0);
    expect(api.paid).toBe(4);
  });

  it("adds up the prices of links too, whose size nobody knows", async () => {
    const links = ["a", "b", "c"].map((name) => `https://example.com/${name}.docx`);
    const { err } = await cli(["convert", ...links, "--to", "pdf", "--out", "out/"]);
    expect(err).toBe("novitora: 3 files. At least 3 credits. You have 5.\n");
  });

  it("counts only what starts a new job, and equal files once", async () => {
    await put(["in/a.docx", "in/b.docx", "in/c.docx"]);
    await put(["in/x/same.docx", "in/y/same.docx"], "same");
    await cli("convert in/a.docx in/b.docx --to pdf --out out");
    // The result is gone, but the job still has its files: that is free.
    await rm(join(dir, "out/b.pdf"));
    // This one is in the way of a result, so nothing is sent for it.
    await put(["out/c.pdf"]);
    const { err, exit } = await cli("convert in --to pdf --out out");
    expect(err).toContain("novitora: 1 file, 4 bytes. At least 1 credit. You have 5.\n");
    expect({ exit, paid: api.paid }).toEqual({ exit: EXIT_FAILED, paid: 3 });
  });

  it("says when that is not enough, goes on without the account, and a test key pays nothing", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    api.account = { test: false, credits: { available: 1, held: 0 }, caller: { caps: [] } };
    expect((await cli("convert in --to pdf --out one")).err).toContain(
      "You have 1. That is not enough for all of them.",
    );
    api.account = { test: true, credits: { available: null, held: 0 }, caller: { caps: [] } };
    expect((await cli("convert in --to txt --out two")).err).toBe(
      "novitora: 2 files, 30 bytes. A test key pays nothing.\n",
    );
    api.onCall = ({ pathname }) => (pathname === "/v1/account" ? { status: 403, code: "missing_scope" } : undefined);
    expect((await cli("convert in --to txt --out three --again")).err).toBe(
      "novitora: 2 files, 30 bytes. At least 2 credits.\n",
    );
  });

  it("with --dry-run shows that line and all names, and starts nothing", async () => {
    await put(["in/a.docx", "in/b.docx", "photo.png", "3-pages.pdf"]);
    await cli("convert in/a.docx --to pdf --out out");
    api.starts.length = 0;
    const { exit, out, err } = await cli("convert in --to pdf --out out --dry-run");
    expect({ exit, out: lines(out) }).toEqual({ exit: EXIT_OK, out: ["out/a.pdf", "out/b.pdf"] });
    expect(err).toContain("1 file, 15 bytes. At least 1 credit. You have 5.");
    // `*` stands for what only the API can tell.
    expect((await cli("run compress-image photo.png --dry-run")).out).toBe("photo-compress-image.*\n");
    expect((await cli("run split-pdf 3-pages.pdf --each --out o --dry-run")).out).toBe("o/3-pages*.*\n");
    await put(["photo.jpg"]);
    expect(await cli("convert photo.png --to jpg --dry-run --record run.jsonl")).toMatchObject({
      exit: EXIT_FAILED,
      err: expect.stringContaining("photo.jpg exists. Pass --overwrite"),
    });
    expect({ starts: api.starts.length, files: await readdir(dir) }).toEqual({
      starts: 0,
      files: ["3-pages.pdf", "in", "out", "photo.jpg", "photo.png"],
    });
    const taken = JSON.parse((await cli("convert photo.png --to jpg --dry-run --json")).out);
    expect(taken).toMatchObject([{ error: { message: expect.stringContaining("photo.jpg exists") } }]);
    const all = JSON.parse((await cli("convert in --to txt --out new --dry-run --json")).out);
    expect(all).toMatchObject([
      { status: "not_started", outputs: ["new/a.txt"] },
      { status: "not_started", outputs: ["new/b.txt"] },
    ]);
  });
});

describe("--max-credits", () => {
  it.each([1, 8])("never spends more, with %i at the same time, and goes on with the next run", async (lanes) => {
    await put(Array.from({ length: 12 }, (_, at) => `in/${at}${at % 4 === 0 ? "-3-minutes" : ""}.docx`));
    const line = `convert in --to pdf --out out --concurrency ${lanes} --max-credits 7`;
    const spent: number[] = [];
    let last = 0;
    for (let runs = 0; runs < 6; runs++) {
      const { exit, err } = await cli(line);
      spent.push(api.paid - last);
      last = api.paid;
      if (exit === EXIT_OK) break;
      expect({ exit, err }).toEqual({ exit: EXIT_REFUSED, err: expect.stringContaining("--max-credits is reached") });
    }
    expect(Math.max(...spent)).toBeLessThanOrEqual(7);
    expect({ paid: api.paid, files: (await readdir(join(dir, "out"))).length }).toEqual({ paid: 18, files: 12 });
  });

  it("sends nothing that costs more than what is left, and gives a big one all there is", async () => {
    await put(["in/a-5-minutes.pdf", "in/b.pdf"]);
    // Nobody knows before how many pages there are.
    const { exit } = await cli("run read-statement in --out out --max-credits 6");
    expect({ exit, paid: api.paid }).toEqual({ exit: EXIT_OK, paid: 6 });
    api = new Api();
    const small = await cli("run read-statement in --out small --max-credits 4 --concurrency 1");
    expect(small).toMatchObject({ exit: EXIT_REFUSED, out: "small/b.pdf\n" });
    expect(small.err).toContain("1 of 4 spent");
    expect(small.err).toContain("1 of 2 files done, 1 not done.");
  });

  it("lets the one that needs more wait until it can have all", async () => {
    const budget = new Budget(6);
    const { signal } = new AbortController();
    const [one, two] = [
      await budget.take(1, 9, () => 2, false, signal),
      await budget.take(1, 9, () => 1, false, signal),
    ];
    expect([one?.credits, two?.credits]).toEqual([3, 3]);
    one?.end(0);
    let isThere = false;
    const alone = budget
      .take(1, 9, () => 1, true, signal)
      .then((hold) => {
        isThere = true;
        return hold;
      });
    await sleep(5);
    expect(isThere).toBe(false);
    two?.end(1);
    expect((await alone)?.credits).toBe(5);
  });

  it("picks up what another run started with another number, and uploads nothing for it", async () => {
    await put(["in/a.docx", "in/b.docx", "in/slow.docx"]);
    const stop = new AbortController();
    const first = cli("convert in --to pdf --out out --max-credits 9", { signal: stop.signal });
    await vi.waitFor(() => expect({ paid: api.paid, jobs: api.jobs.size }).toEqual({ paid: 2, jobs: 3 }), 5000);
    await vi.waitFor(async () => expect(await readdir(join(dir, "out"))).toEqual(["a.pdf", "b.pdf"]), 5000);
    stop.abort();
    expect((await first).err).toContain("1 job goes on without you. The same command goes on from here");
    await rm(join(dir, "out/a.pdf"));
    api.starts.length = 0;
    const job = [...api.jobs.values()].find(({ status }) => status === "running");
    Object.assign(job ?? {}, { status: "failed", error: { code: "file_damaged", message: "Damaged." } });
    const { exit } = await cli("convert in --to pdf --out out --max-credits 4 --max-wait 0");
    expect({ exit, sent: sent(), files: await readdir(join(dir, "out")) }).toEqual({
      exit: 4,
      sent: ["slow.docx"],
      files: ["a.pdf", "b.pdf"],
    });
    expect(api.paid).toBe(2);
  });

  it("comes to its end when a job is only started, or breaks off", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    const line = "convert in --to pdf --out out --max-credits 1";
    expect(await cli(`${line} --no-wait`)).toMatchObject({
      exit: EXIT_REFUSED,
      err: expect.stringContaining("1 of 2 files started, 1 not done."),
    });
    // The job began, and nobody hears what it costs.
    api = new Api();
    api.onCall = ({ pathname }) => (/jobs./.test(pathname) ? { status: 500, code: "internal_error" } : undefined);
    await put(["in2/slow.docx", "in2/z.docx"]);
    const broken = await cli("convert in2 --to pdf --out out2 --max-credits 1 --max-wait 1");
    expect(broken.err).toContain("--max-credits is reached: 1 of 1 spent");
  }, 60_000);

  it("counts one job for two equal files once", async () => {
    await put(["in/1/same.docx", "in/2/same.docx"], "same");
    await put(["in/a.docx", "in/b.docx"]);
    const { exit } = await cli("convert in --to pdf --out out --max-credits 3 --concurrency 2");
    expect({ exit, paid: api.paid }).toEqual({ exit: EXIT_OK, paid: 3 });
  });

  it.each([
    [8, 0],
    [8, 2],
    [9, 2],
    [20, 2],
  ])("tries equal files again when their part of %i was too small, after %i looks", async (most, looks) => {
    api.looks = looks;
    await put(["in/1/5-minutes.pdf", "in/2/5-minutes.pdf"], "same");
    const { exit, out } = await cli(`run read-statement in --out out --max-credits ${most}`);
    expect({ exit, out: lines(out), paid: api.paid }).toEqual({
      exit: EXIT_OK,
      out: ["out/1/5-minutes.pdf", "out/2/5-minutes.pdf"],
      paid: 5,
    });
  });

  it("counts a job once when equal files wait for it at the same time", async () => {
    await put(["in/1/3-minutes.pdf", "in/2/3-minutes.pdf"], "same");
    await put(["in/9-minutes.pdf"]);
    api.looks = 2;
    const { exit, err } = await cli("run read-statement in --out out --max-credits 10 --concurrency 2");
    expect({ exit, err, paid: api.paid }).toEqual({
      exit: EXIT_REFUSED,
      err: expect.stringContaining("3 of 10 spent"),
      paid: 3,
    });
  });

  it("has enough for equal files when there is enough for one", async () => {
    await put(["in/1/same.docx", "in/2/same.docx"], "same");
    const line = "convert in --to pdf --out out";
    expect(await cli(`${line} --max-credits 1 --concurrency 2`)).toMatchObject({ exit: EXIT_OK });
    expect({ paid: api.paid, files: lines((await readdir(join(dir, "out"))).join("\n")) }).toEqual({
      paid: 1,
      files: ["1", "2"],
    });
    api = new Api();
    await put(["in/a.docx"]);
    const started = await cli(`${line} --max-credits 2 --concurrency 1 --no-wait`);
    expect({ exit: started.exit, paid: api.paid }).toEqual({ exit: EXIT_OK, paid: 2 });
    // One that is not ready in time is still one job.
    api = new Api();
    await put(["late/1/slow.docx", "late/2/slow.docx"], "same");
    await put(["late/z.docx"]);
    const most = "--max-credits 2 --option max_credits=1 --max-wait 1 --concurrency 1";
    const late = await cli(`convert late --to pdf --out out ${most}`);
    expect({ exit: late.exit, sent: sent() }).toEqual({ exit: EXIT_NOT_READY, sent: ["slow.docx", "z.docx"] });
    api = new Api();
    const named = await cli(`${line} --max-credits 9 --option reference=mine --overwrite`);
    expect({ exit: named.exit, paid: api.paid }).toEqual({ exit: EXIT_OK, paid: 2 });
  });

  it("begins anew what had too little in an earlier run", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    await cli("convert in --to pdf --out out --no-wait --max-credits 2");
    const early = [...api.jobs.values()];
    for (const job of early) Object.assign(job, { status: "running", outputs: [], output_count: 0, credits: 0 });
    api.onCall = ({ pathname }) => {
      for (const job of early)
        if (pathname.endsWith(job.id))
          Object.assign(job, { status: "failed", error: { code: "max_credits_reached", message: "Too little." } });
      return undefined;
    };
    const { exit } = await cli("convert in --to pdf --out out --max-credits 9");
    expect({ exit, paid: api.paid, jobs: api.jobs.size }).toEqual({ exit: EXIT_OK, paid: 2, jobs: 4 });
  });

  it("finds a job that began after it looked", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    await cli("convert in --to pdf --out one");
    // As if the list had not had them yet.
    const { fetch } = api;
    let lists = 0;
    const late: typeof fetch = async (address, init) =>
      String(address).includes("/v1/jobs?") && lists++ < 2
        ? new Response('{"data":[],"next_cursor":null}', { headers: { "content-type": "application/json" } })
        : fetch(address, init);
    Object.assign(api, { fetch: late });
    const { exit } = await cli("convert in --to pdf --out two --max-credits 9 --concurrency 1");
    expect({ exit, paid: api.paid }).toEqual({ exit: EXIT_OK, paid: 2 });
  });
});

describe("--record", () => {
  const line = "convert in --to pdf --out out --record run.jsonl";

  it("pays nothing for what is done, wherever the results, the files and the key are by now", async () => {
    await put(["in/a.docx", "in/b.docx", "in/c-damaged.docx"]);
    expect((await cli(line)).exit).toBe(EXIT_FAILED);
    // The lines come sorted by their time, and the damaged file can end a second before the others.
    const one = (await record()).find(({ inputs }) => inputs[0].name === "a.docx");
    expect(one).toMatchObject({
      inputs: [{ path: join(dir, "in/a.docx"), name: "a.docx", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }],
      tool: "convert",
      status: "succeeded",
      outputs: [{ path: join(dir, "out/a.pdf"), size: 11 }],
      job_id: expect.stringMatching(/^job_/),
      credits: 1,
      error: null,
    });
    // The machine is another one, a month later: no files, no jobs, another key, another folder.
    api = new Api();
    await rm(join(dir, "out"), { recursive: true });
    await rename(join(dir, "in"), join(dir, "elsewhere"));
    const again = await cli(line.replace("in ", "elsewhere "), { key: "nvt_live_eu_other" });
    expect({ exit: again.exit, out: again.out, sent: sent(), paid: api.paid }).toEqual({
      exit: EXIT_FAILED,
      out: "",
      sent: ["c-damaged.docx"],
      paid: 0,
    });
    expect(again.err).toContain("2 files are done already in run.jsonl, so nothing was sent for them.");
    // Other bytes, another option and --again are new work.
    await put(["elsewhere/a.docx"], "changed");
    await cli(line.replace("in ", "elsewhere "));
    await cli(line.replace("in ", "elsewhere/b.docx ").replace("pdf", "txt"));
    await cli(`${line.replace("in ", "elsewhere/b.docx ")} --again`);
    expect(sent().filter((name) => !name?.includes("damaged"))).toEqual(["a.docx", "b.docx", "b.docx"]);
  });

  it("gives each of two equal files its result, and tells again what was found out", async () => {
    await put(["in/x/same.docx", "in/y/same.docx"], "same");
    const stop = new AbortController();
    api.onDownload = () => stop.abort();
    await cli(`${line} --concurrency 1`, { signal: stop.signal });
    api.onDownload = () => {};
    await cli(line);
    expect(await readdir(join(dir, "out"), { recursive: true })).toHaveLength(4);
    expect(await record()).toHaveLength(2);

    await put(["a.pdf", "b.pdf"]);
    const facts = await cli("run file-info a.pdf b.pdf --record facts.jsonl --json");
    api = new Api();
    const known = JSON.parse((await cli("run file-info a.pdf b.pdf --record facts.jsonl --json")).out);
    expect(known).toEqual(JSON.parse(facts.out).map((one: object) => ({ ...one, from_record: true })));
    expect(api.starts).toHaveLength(0);
  });

  it("gives a copy a result of its own while the first file is still there", async () => {
    await put(["in/1/same.docx"], "same");
    await cli(line);
    await put(["in/2/same.docx"], "same");
    expect((await cli(line)).out).toBe("out/1/same.pdf\nout/2/same.pdf\n");
    // Also when only the copy is asked for.
    await put(["in3/same.docx"], "same");
    expect((await cli("convert in3 --to pdf --out three --record run.jsonl")).out).toBe("three/same.pdf\n");
    expect(api.paid).toBe(1);
    // Moved, it is the same file.
    await rename(join(dir, "in"), join(dir, "elsewhere"));
    const moved = await cli("convert elsewhere --to pdf --out new --record run.jsonl", { key: "nvt_live_eu_other" });
    expect(moved).toMatchObject({ exit: EXIT_OK, err: expect.stringContaining("2 files are done already") });
    expect(api.paid).toBe(1);
  });

  it("knows a file that was moved away from the one beside it", async () => {
    await put(["in/a.pdf", "in/b.pdf"]);
    const merge = (files: string, out: string) => `run merge-pdf ${files} --out ${out} --record run.jsonl`;
    await cli(merge("in/a.pdf in/b.pdf", "one.pdf"));
    await mkdir(join(dir, "else"));
    await rename(join(dir, "in/a.pdf"), join(dir, "else/a.pdf"));
    const other = { key: "nvt_live_eu_other" };
    expect(await cli(merge("else/a.pdf in/b.pdf", "two.pdf"), other)).toMatchObject({
      exit: EXIT_OK,
      err: expect.stringContaining("done already"),
    });
    expect(api.starts).toHaveLength(1);
    // Beside what has only an id, a copy is still a copy.
    const { signal } = new AbortController();
    const kept = await RunRecord.open(join(dir, "ids.jsonl"), { isReader: false, warn: () => {}, signal });
    const work = (path: string) => ({
      tool: "merge-pdf",
      options: "",
      inputs: [path, "file_1"].map((one) => ({ path: one, name: basename(one), sha256: "" })),
    });
    const rest = { at: "", status: "succeeded", outputs: [], job_id: null, credits: null, warnings: [], error: null };
    await kept.write({ ...work(join(dir, "in/b.pdf")), ...rest });
    expect(await kept.linesOf([work(join(dir, "copy/b.pdf"))])).toEqual([undefined]);
    await rm(join(dir, "in/b.pdf"));
    expect(await kept.linesOf([work(join(dir, "copy/b.pdf"))])).toMatchObject([{ tool: "merge-pdf" }]);
    await kept.close();
  });

  it("writes down the bytes that were sent, and not what the file is by then", async () => {
    await put(["in/a.docx"]);
    api.looks = 1;
    api.onCall = ({ pathname }) => {
      if (/jobs.job_1$/.test(pathname)) writeFileSync(join(dir, "in/a.docx"), "written meanwhile");
      return undefined;
    };
    await cli(line);
    api.looks = 0;
    const next = await cli(`${line} --overwrite`);
    expect(next.err).not.toContain("done already");
    expect({ exit: next.exit, paid: api.paid }).toEqual({ exit: EXIT_OK, paid: 2 });
  });

  it("takes no other file for a result, and keeps what was found beside the files", async () => {
    await put(["docs/a.pdf"]);
    const one = "run ocr-pdf docs/a.pdf --each --out docs/o --json --record run.jsonl";
    const first = JSON.parse((await cli(one)).out);
    expect(JSON.parse((await cli(one)).out)).toEqual([{ ...first[0], from_record: true }]);
    await put(["p/a.png"]);
    await cli("run compress-image p/a.png --out p/small.png --record b.jsonl");
    await put(["p/small.png"], "another file with that name");
    const both = await cli("run compress-image p/a.png p/small.png --out done/ --record b.jsonl");
    expect(both).toMatchObject({ exit: EXIT_OK, out: expect.stringContaining("done/small.png") });
    // One that took the place of its own file is no result of an earlier run either.
    const asLong = "as its size"; // and so are the results of the test's API
    await put(["p/a.png"], asLong);
    await cli("run compress-image p/a.png --out p/a.png --overwrite --record d.jsonl");
    expect((await stat(join(dir, "p/a.png"))).size).toBe(asLong.length);
    await put(["p/a.png"], asLong);
    const own = await cli("run compress-image p/a.png --out p/a.png --overwrite --record d.jsonl --json");
    expect(JSON.parse(own.out)).toMatchObject([{ from_record: true }]);
  });

  it("makes no record for a line that is wrong", async () => {
    for (const wrong of ["convert missing.docx --to pdf", "convert . --to pdf --out . --watch"])
      expect((await cli(`${wrong} --record new.jsonl`)).exit).toBe(EXIT_USAGE);
    expect(await readdir(dir)).toEqual([]);
    await put(["a.docx", "b.docx"]);
    expect((await cli("convert a.docx b.docx --to pdf --out all.pdf --record new.jsonl")).exit).toBe(EXIT_USAGE);
    expect(await readdir(dir)).toEqual(["a.docx", "b.docx"]);
    // One that was there stays, whatever it holds.
    await cli("convert a.docx --to pdf --out a.pdf --record old.jsonl");
    const before = await readFile(join(dir, "old.jsonl"), "utf8");
    await cli("convert a.docx b.docx --to pdf --out all.pdf --record old.jsonl");
    expect(await readFile(join(dir, "old.jsonl"), "utf8")).toBe(before);
  });

  it("knows what was made without a file, and prints facts again", async () => {
    const speech = ["run", "make-speech", "--option", "text=Good morning", "--out", "a.mp3", "--record", "r.jsonl"];
    await cli(speech);
    await rm(join(dir, "a.mp3"));
    await put(["a.pdf"]);
    const facts = await cli("run file-info a.pdf --record facts.jsonl");
    api = new Api();
    expect(await cli(speech, { key: "nvt_live_eu_other" })).toMatchObject({ exit: EXIT_OK, out: "" });
    expect((await cli("run file-info a.pdf --record facts.jsonl")).out).toBe(facts.out);
    expect(facts.out).toContain('"format": "pdf"');
    // A file beside the words is no main file.
    await put(["logo.png"]);
    const chart = "run draw-chart --option title=x --file logo=logo.png --out c.png --record c.jsonl";
    await cli(chart);
    expect(api.starts.splice(0)).toHaveLength(1);
    await rm(join(dir, "c.png"));
    expect(await cli(chart)).toMatchObject({ exit: EXIT_OK, out: "" });
    expect(api.starts).toHaveLength(0);
    expect(await cli("run file-info facts.jsonl --record facts.jsonl")).toMatchObject({ exit: EXIT_USAGE });
  });

  it("holds no key, no link and no option", async () => {
    await put(["locked.pdf"]);
    api.onStart = ({ tool }) => (tool === "convert" ? { status: 422, code: "file_not_found" } : undefined);
    await cli("run compress-image https://example.com/secret-path/a.png?token=hidden --record run.jsonl --out o");
    await cli("run split-pdf locked.pdf --option password=hunter2 --record run.jsonl --out o/x.pdf");
    api.onStart = () => undefined;
    api.facts = { format: "pdf", source: "https://example.com/secret-path/b.pdf?token=hidden" };
    await cli("run file-info https://example.com/secret-path/b.pdf?token=hidden --record run.jsonl");
    const text = await readFile(join(dir, "run.jsonl"), "utf8");
    expect(text.split("\n")).toHaveLength(5);
    expect(text).not.toMatch(/topsecret|hunter2|https?:|example\.com|secret-path|hidden/);
    expect((await stat(join(dir, "run.jsonl"))).mode & 0o077).toBe(process.platform === "win32" ? 0o066 : 0);
  });

  it("gives back what was found in a file as it was found", async () => {
    await put(["a.pdf"]);
    api.facts = { format: "pdf", about: "https://example.com/" };
    const facts = await cli("run file-info a.pdf --record run.jsonl --again");
    expect(facts.out).toContain("https://example.com/");
    expect((await cli("run file-info a.pdf --record run.jsonl")).out).toBe(facts.out);
    expect(api.starts).toHaveLength(1);
  });

  it("writes no link, wherever it stands in a line", async () => {
    const record = await RunRecord.open(join(dir, "run.jsonl"), {
      isReader: false,
      warn: () => {},
      signal: new AbortController().signal,
    });
    const link = "https://example.com/secret-path?token=hidden";
    await record.write({
      at: "",
      inputs: [{ path: link, name: "", sha256: "" }],
      tool: "merge-pdf",
      options: "",
      status: "failed",
      outputs: [],
      job_id: null,
      credits: null,
      warnings: [{ code: "x", message: `See "${link}".` }],
      error: { code: null, message: `Gone:\n${link}` },
    });
    await record.close();
    const text = await readFile(join(dir, "run.jsonl"), "utf8");
    expect(text).not.toMatch(/http|secret|hidden/);
    expect(JSON.parse(text.split("\n")[1] ?? "")).toMatchObject({ warnings: [{ message: 'See "a link".' }] });
  });

  it("gets over half a line, and never touches a file that is no record", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    await cli(line);
    const path = join(dir, "run.jsonl");
    const whole = await readFile(path, "utf8");
    await writeFile(path, whole.slice(0, -40));
    const again = await cli(line);
    expect(again.err).toContain("The last line of run.jsonl is not whole");
    expect({ paid: api.paid, lines: (await record()).length }).toEqual({ paid: 2, lines: 2 });
    // A line in the middle that nobody can read does not take the others with it.
    await writeFile(path, (await readFile(path, "utf8")).replace(/"tool"/, "tool"));
    expect((await cli(line)).err).toContain("1 line of run.jsonl cannot be read, so it does not count.");
    // Stopped within its very first line.
    await writeFile(path, whole.slice(0, 30));
    expect((await cli(line)).exit).toBe(EXIT_OK);
    expect(await record()).toHaveLength(2);
    for (const [name, text] of [
      ["letter.txt", "Dear Ada,\nhello"],
      ["short.txt", "Dear"],
    ] as const) {
      await put([name], text);
      const { exit, err } = await cli(line.replace("run.jsonl", name));
      expect({ exit, err }).toEqual({ exit: EXIT_USAGE, err: expect.stringContaining("is not a record") });
      expect(await readFile(join(dir, name), "utf8")).toBe(text);
    }
    expect(api.paid).toBe(2);
  });

  it("lets only one run write, and takes over from one that was killed", async () => {
    await put(["in/a.docx", "in/slow.docx"]);
    const stop = new AbortController();
    const first = cli(line, { signal: stop.signal });
    await vi.waitFor(async () => expect(await readdir(dir)).toContain("run.jsonl.lock"), 5000);
    const second = await cli(line);
    expect(second).toMatchObject({ exit: EXIT_USAGE, err: expect.stringContaining("Another run is using run.jsonl.") });
    stop.abort();
    expect((await first).exit).toBe(EXIT_STOPPED);
    expect(await readdir(dir)).not.toContain("run.jsonl.lock");
    // No program has this number.
    const { hostname } = await import("node:os");
    await writeFile(join(dir, "run.jsonl.lock"), JSON.stringify({ id: "x", pid: 2 ** 30, host: hostname() }));
    expect((await cli("convert in/a.docx --to pdf --out out --record run.jsonl")).exit).toBe(EXIT_OK);
    expect(await readdir(dir)).not.toContain("run.jsonl.lock");
  });

  it("has one owner when several take over the lock of a dead run", async () => {
    const path = join(dir, "x.lock");
    const { hostname } = await import("node:os");
    const dead = JSON.stringify({ id: "x", pid: 2 ** 30, host: hostname() });
    await writeFile(path, dead);
    // One of them was killed too, while it took over: at the same second, and with the same id.
    const at = 1_800_000_000;
    const claim = `${path}.${createHash("sha256").update(`0 x ${at}000`).digest("hex").slice(0, 16)}`;
    await writeFile(claim, dead);
    for (const file of [path, claim]) await utimes(file, at, at);
    const { signal } = new AbortController();
    const all = await Promise.all(Array.from({ length: 6 }, () => lock(path, signal)));
    expect(all.filter(Boolean)).toHaveLength(1);
    await Promise.all(all.map((one) => one?.release()));
    expect(await readdir(dir)).toEqual([]);
  });

  it("does not take itself for a file, and refuses what cannot be written down", async () => {
    await put(["in/a.docx"]);
    await cli("run file-info in/* --record in/run.docx");
    await cli("run file-info in/* --record in/run.docx");
    // A shell gives the names themselves.
    await cli("run file-info in/a.docx in/run.docx --record in/run.docx");
    expect(sent()).toEqual(["a.docx"]);
    for (const more of ["--no-wait", "--record  ", "--record in"]) {
      const words = ["convert", "in", "--to", "pdf", "--out", "out", "--record", "run.jsonl", ...more.split(" ")];
      expect((await cli(words)).exit).toBe(EXIT_USAGE);
    }
    expect((await cli(line.replace("run.jsonl", "nowhere/run.jsonl"))).err).toContain("No record can be kept at");
  });
});

describe("what stays out", () => {
  it("takes away what --exclude names, whichever way it is written", async () => {
    await put(["in/a.docx", "in/drafts/b.docx", "in/x/drafts/c.docx", "in/x/d.tmp.docx", "in/Drafts2/e.docx"]);
    const taken = async (...more: string[]) => {
      const words = ["convert", "in", "--to", "pdf", "--out", "out", "--dry-run", ...more];
      const { out, err } = await cli(words);
      return { out: lines(out).map((one) => one.slice(4, -4)), err };
    };
    expect((await taken("--exclude", "drafts/**")).out).toEqual(["Drafts2/e", "a", "x/d.tmp", "x/drafts/c"]);
    expect((await taken("--exclude", "in/drafts")).out).toEqual(["Drafts2/e", "a", "x/d.tmp", "x/drafts/c"]);
    expect((await taken("--exclude", "drafts")).out).toEqual(["Drafts2/e", "a", "x/d.tmp"]);
    const both = await taken("--exclude", "DRAFTS*", "--exclude", "*.tmp.docx");
    expect(both.out).toEqual(["a"]);
    expect(both.err).toContain("4 files left out by --exclude.");
    expect((await taken("--exclude", "darfts")).err).toContain('--exclude "darfts" fits none of the files.');
    expect((await taken("--exclude", "**")).err).toContain("--exclude leaves out every file.");
    // A shell has made names of a pattern.
    const names = await cli("convert in/a.docx in/x/d.tmp.docx --to pdf --out out --dry-run --exclude *.tmp.docx");
    expect(names.out).toBe("out/a.pdf\n");
    expect((await cli("convert in/a.docx --to pdf --exclude in")).exit).toBe(EXIT_USAGE);
  });

  it("holds back what --exclude names, wherever the search begins", async () => {
    await put([
      "film.mp4",
      "drafts/a.srt",
      "docs/a.docx",
      "docs/drafts/s.docx",
      "docs/drafts/deep/t.docx",
      "docs/IMG (1).docx",
      "docs/b[1].docx",
    ]);
    await put(["docs/[2024-01] c.docx"]);
    const outside = join(dir, "..", `outside-${process.pid}.docx`);
    await writeFile(outside, "outside");
    if (process.platform !== "win32") await symlink(join(dir, "docs/a.docx"), join(dir, "link.docx"));
    const taken = async (files: string, exclude: string) => {
      const words = ["convert", ...files.split("|"), "--to", "pdf", "--out", "out/", "--dry-run", "--json"];
      const { exit, out } = await cli([...words, "--exclude", exclude]);
      return exit === EXIT_USAGE
        ? []
        : JSON.parse(out)
            .map((one: { inputs: string[] }) => basename(one.inputs[0] ?? ""))
            .sort();
    };
    for (const [files, exclude] of [
      ["docs/drafts/**/*.docx", "docs/drafts"],
      ["docs/drafts/deep/*.docx", "docs/drafts/**"],
      ["docs/drafts/deep/*.docx", "drafts"],
      ["docs/drafts/*.docx", "**/drafts/**"],
      ["docs/drafts", "./docs/DRAFTS/"],
      ["docs/drafts/deep", join(dir, "docs/drafts")],
      [`../${basename(outside)}`, "*.docx"],
      [`../${basename(outside)}`, `../${basename(outside)}`],
      [`../${basename(outside)}`, `./../${basename(outside)}`],
      [`../${basename(outside)}`, `docs/..//../${basename(outside)}`],
      ["docs/a.docx", ".//docs/drafts/../"],
      ["docs/a.docx", "."],
      ["docs/a.docx", ".."],
      ["docs/a.docx", " "],
      ["docs/IMG (1).docx", "IMG (1)*"],
      ["docs/b[1].docx", "docs/B[1].docx"],
      ["docs/[2024-01] c.docx", "[2024-01] C.docx"],
      ["docs/[2024-01] c.docx", `../${basename(dir)}/docs/[2024-01] c.docx`],
      ["docs/a.docx", join(dir, "docs").slice(process.platform === "win32" ? 2 : 0)],
      ["docs/b[1].docx", `../${basename(dir)}/docs/b[1].docx`],
    ] as const)
      expect({ files, exclude, taken: await taken(files, exclude) }).toEqual({ files, exclude, taken: [] });
    // One pattern that is emptied takes nothing from the others.
    expect(await taken("docs/a.docx|docs/drafts/*.docx", "drafts")).toEqual(["a.docx"]);
    const beside = await cli("run add-subtitles film.mp4 --file subtitles=drafts/a.srt --out o.mp4 --exclude drafts");
    expect(beside).toMatchObject({
      exit: EXIT_USAGE,
      err: expect.stringContaining("--exclude leaves out drafts/a.srt"),
    });
    // What was held back would have fitted, so the other folder goes on.
    await put(["one/a.docx", "one/notes.xyz", "one/SCAN.DOCX", "two/b.docx"]);
    expect(await taken("one|two", "a.docx")).toEqual(["SCAN.DOCX", "b.docx"]);
    await rm(join(dir, "one/SCAN.DOCX"));
    expect(await taken("one|two", "a.docx")).toEqual(["b.docx"]);
    expect(await taken("one|two", "one/*")).toEqual(["b.docx"]);
    await put(["three/old.qqq", "two/old.qqq"]);
    expect(await taken("three|two", "*.qqq")).toEqual(["b.docx"]);
    // The API hears nothing about files that stay here.
    expect(api.requests.filter(({ url }) => url.href.includes("qqq"))).toEqual([]);
    // Without --exclude it would be refused as well.
    await put(["four/note.xyz", "four/old.qqq"]);
    expect((await cli("convert two four --to pdf --out out --dry-run --exclude *.qqq")).exit).toBe(EXIT_USAGE);
    await put(["one/SCAN.DOCX"]);
    const loud = await cli("convert one/*.docx two --to pdf --out out --dry-run --exclude a.docx");
    expect(loud).toMatchObject({ exit: EXIT_OK, err: expect.stringContaining("such as SCAN.DOCX") });
    // The root of a drive holds everything.
    expect(await taken("docs/a.docx", parse(dir).root)).toEqual([]);
    expect(await taken("docs/a.docx", "../".repeat(40))).toEqual([]);
    // Where the folder with everything lies says nothing about what is in it.
    expect(await taken("docs/drafts", basename(dir))).toEqual(["s.docx", "t.docx"]);
    if (process.platform !== "win32")
      expect(await taken("link.docx|docs/drafts/s.docx", "drafts")).toEqual(["link.docx"]);
    await rm(outside);
  });

  it("tells about files whose ending is in capital letters", async () => {
    await put(["in/a.docx", "in/SCAN.DOCX", "in/x/B.Docx", "in/c.md"]);
    const some = await cli("convert in/**/*.docx --to pdf --out out --dry-run");
    expect(some.err).toContain("2 files left out, because their endings are in capital letters, such as SCAN.DOCX.");
    await rm(join(dir, "in/a.docx"));
    const none = await cli("convert in/*.docx --to pdf --out out --dry-run");
    expect(none).toMatchObject({ exit: EXIT_USAGE, err: expect.stringContaining("A pattern with *.DOCX finds it.") });
    expect((await cli("convert in/*.md --to pdf --out out --dry-run")).err).not.toContain("capital");
    // It would not have been sent in any case, so --exclude has done nothing.
    const slip = await cli("convert in/*.md --to pdf --out out --dry-run --exclude SCAN.DOCX");
    expect(slip.err).toContain('--exclude "SCAN.DOCX" fits none of the files.');
  });
});

describe("what passes by itself", () => {
  it("waits until a limit is over, says until when, and stops at once for a wrong key", async () => {
    await put(["in/a.docx", "in/b.docx", "in/c.docx"]);
    let began = 0;
    api.onStart = () => {
      began ||= Date.now();
      if (Date.now() - began >= 90_000) return undefined;
      return { status: 429, code: "unpaid_limit_reached", headers: { "retry-after": "61" } };
    };
    const { exit, err } = await fast(() => cli("convert in --to pdf --out out"));
    expect({ exit, paid: api.paid }).toEqual({ exit: EXIT_OK, paid: 3 });
    expect(err).toMatch(
      /about unpaid_limit_reached It goes on by itself at (\d{4}-\d\d-\d\d )?\d\d:\d\d, in about 1 minute\./,
    );
    // One file alone does not keep anybody waiting.
    api.onStart = () => ({ status: 429, code: "unpaid_limit_reached", headers: { "retry-after": "120" } });
    expect((await cli("convert in/a.docx --to txt --out new")).exit).toBe(EXIT_REFUSED);
    api.onStart = () => ({ status: 500, code: "internal_error" });
    api.starts.length = 0;
    expect((await cli("convert in/a.docx --to txt --out new")).exit).toBe(EXIT_FAILED);
    expect(api.starts).toHaveLength(3);
    // The list of jobs and the account say the same, and the first start still tells it.
    api.onCall = ({ pathname }) =>
      /tools|formats/.test(pathname) ? undefined : { status: 401, code: "invalid_credentials" };
    api.onStart = () => ({ status: 401, code: "invalid_credentials" });
    api.starts.length = 0;
    const wrong = await cli("convert in --to txt --out new --concurrency 1 --json");
    expect({ exit: wrong.exit, starts: api.starts.length }).toEqual({ exit: EXIT_REFUSED, starts: 1 });
    expect(JSON.parse(wrong.out)).toMatchObject([{ error: { code: "invalid_credentials" } }, {}, {}]);
  });

  it("asks no second time at once, whatever the answer says", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    api.onStart = () => ({ status: 429, code: "rate_limited", headers: { "retry-after": "0" } });
    const alone = await cli("convert in/a.docx --to pdf --out a.pdf");
    expect(alone).toMatchObject({ exit: EXIT_REFUSED, err: expect.stringContaining("about rate_limited") });
    expect(alone.err).not.toContain("It goes on by itself");
    const tries = api.starts.length;
    expect(tries).toBeLessThanOrEqual(3);
    // A folder waits for a second each time, until the limit is over.
    let left = 3;
    api.onStart = () =>
      left-- > 0 ? { status: 429, code: "rate_limited", headers: { "retry-after": "0" } } : undefined;
    expect(await cli("convert in --to pdf --out out --concurrency 1")).toMatchObject({
      exit: EXIT_OK,
      err: expect.stringMatching(/It goes on by itself at .*, in about 1 second/),
    });
  });

  it("goes on when the network comes back, and pays once", async () => {
    await put(["in/a.docx", "in/b.docx", "in/c.docx"]);
    let broken = 0;
    api.onCall = () => {
      if (api.starts.length < 1 || broken >= 12) return undefined;
      broken++;
      throw new TypeError("fetch failed");
    };
    const { exit, err } = await fast(() => cli("convert in --to pdf --out out"));
    expect({ exit, paid: api.paid, broken }).toEqual({ exit: EXIT_OK, paid: 3, broken: 12 });
    expect(err).not.toContain("failed");
  });

  it("waits for the network also while it looks at what is there", async () => {
    await put(["in/a/120-pages.pdf", "in/b/120-pages.pdf"]);
    const line = "run split-pdf in --option every=1 --each --out out";
    await cli(line);
    let broken = 0;
    api.onCall = ({ pathname }) => {
      if (!pathname.endsWith("/outputs") || broken >= 8) return undefined;
      broken++;
      throw new TypeError("fetch failed");
    };
    const { exit, err } = await fast(() => cli(line));
    expect({ exit, broken, paid: api.paid }).toEqual({ exit: EXIT_OK, broken: 8, paid: 2 });
    expect(err).toContain("2 results were here already");
  });

  it("waits for the network also while it asks for what was found", async () => {
    await put(["in/a.pdf", "in/b.pdf"]);
    const ocr = "run ocr-pdf in --each --out out";
    await cli(ocr);
    let broken = 0;
    api.onCall = ({ pathname }) => {
      if (!/jobs.job_\d+$/.test(pathname) || broken >= 8) return undefined;
      broken++;
      throw new TypeError("fetch failed");
    };
    const { out } = await fast(() => cli(`${ocr} --json`));
    expect(broken).toBe(8);
    expect(JSON.parse(out).map(({ data }: { data: unknown }) => data)).toEqual([{ page_count: 1 }, { page_count: 1 }]);
  });

  it("needs the file no more once its job runs", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    let broken = 0;
    api.onCall = ({ host }) => {
      if (host !== "files.test" || api.starts.length < 2 || broken >= 8) return undefined;
      broken++;
      rmSync(join(dir, "in"), { recursive: true, force: true });
      throw new TypeError("fetch failed");
    };
    const { exit, err } = await fast(() => cli("convert in --to pdf --out out --max-credits 9 -c 1"));
    expect({ exit, err, broken }).toEqual({ exit: EXIT_OK, err: expect.anything(), broken: 8 });
    expect(await readdir(join(dir, "out"))).toEqual(["a.pdf", "b.pdf"]);
  });
});

describe("--watch", () => {
  const line = "convert in --to pdf --out in/done --watch";
  const during = async (more: string, work: () => Promise<void>) => {
    const stop = new AbortController();
    const running = cli(`${line}${more}`, { signal: stop.signal });
    try {
      await work();
    } finally {
      stop.abort();
    }
    return running;
  };
  const made = async () => (await readdir(join(dir, "in/done")).catch(() => [])).sort();

  it("converts what is there and what comes, each once, and leaves its results alone", async () => {
    await put(["in/a.docx"]);
    const { exit, out, err } = await during("", async () => {
      await vi.waitFor(async () => expect(await made()).toEqual(["a.pdf"]), 5000);
      await put(["in/b.docx", "in/notes.xyz"]);
      await vi.waitFor(async () => expect(await made()).toEqual(["a.pdf", "b.pdf"]), 5000);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect({ exit, out: lines(out), paid: api.paid }).toEqual({
      exit: EXIT_STOPPED,
      out: ["in/done/a.pdf", "in/done/b.pdf"],
      paid: 2,
    });
    // What is left out is told once, not with each look.
    expect(err.match(/left out/g)).toHaveLength(1);
    expect(err).toContain("stopped, 2 of 2 files done.");
  });

  it.each(["", " --record run.jsonl"])("gives a copy that comes later a result of its own%s", async (more) => {
    await put(["in/1/same.docx"], "same");
    const { out } = await during(more, async () => {
      await vi.waitFor(async () => expect(await made()).toEqual(["1"]), 5000);
      await put(["in/2/same.docx"], "same");
      await vi.waitFor(async () => expect(await readdir(join(dir, "in/done/2"))).toEqual(["same.pdf"]), 5000);
    });
    expect({ out: lines(out), paid: api.paid }).toEqual({
      out: ["in/done/1/same.pdf", "in/done/2/same.pdf"],
      paid: 1,
    });
  });

  it("gives a file that was moved in the folder its result there too", async () => {
    await put(["in/1/same.docx"], "same");
    const { out } = await during("", async () => {
      await vi.waitFor(async () => expect(await made()).toEqual(["1"]), 5000);
      await rename(join(dir, "in/1"), join(dir, "in/2"));
      await vi.waitFor(async () => expect(await readdir(join(dir, "in/done/2"))).toEqual(["same.pdf"]), 5000);
    });
    expect({ out: lines(out), paid: api.paid }).toEqual({
      out: ["in/done/1/same.pdf", "in/done/2/same.pdf"],
      paid: 1,
    });
  });

  // A busy machine can stand still for longer than a file has to. Then this is no fault, and it is tried again.
  it("waits until a file has stopped growing", { retry: 2 }, async () => {
    await put(["in/x.txt"]);
    await during("", async () => {
      await writeFile(join(dir, "in/big.docx"), "");
      for (let at = 0; at < 12; at++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        await appendFile(join(dir, "in/big.docx"), "more ");
        expect(api.starts).toHaveLength(0);
      }
      await vi.waitFor(async () => expect(await made()).toEqual(["big.pdf"]), 5000);
    });
    expect(api.starts).toHaveLength(1);
  });

  it("begins with an empty folder, and gets over a time without a network", async () => {
    await mkdir(join(dir, "in"));
    let isAway = false;
    api.onCall = () => {
      if (isAway) throw new TypeError("fetch failed");
      return undefined;
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"], shouldAdvanceTime: true, advanceTimeDelta: 40 });
    const { err } = await during("", async () => {
      await put(["in/a.docx"]);
      await vi.waitFor(async () => expect(await made()).toEqual(["a.pdf"]), 5000);
      isAway = true;
      await put(["in/b.docx"]);
      const calls = api.requests.length;
      await vi.waitFor(() => expect(api.requests.length).toBeGreaterThan(calls), 5000);
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
      expect(await made()).toEqual(["a.pdf"]);
      isAway = false;
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(async () => expect(await made()).toEqual(["a.pdf", "b.pdf"]), 5000);
    });
    vi.useRealTimers();
    expect(api.paid).toBe(2);
    expect(err).toContain("The API does not answer. It goes on by itself as soon as it does.");
  });

  it("stops for a wrong key and at --max-credits, and refuses what does not fit", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    expect(await cli(`${line} --max-credits 1`)).toMatchObject({
      exit: EXIT_REFUSED,
      err: expect.stringContaining("--max-credits is reached: 1 of 1 spent"),
    });
    api.onStart = () => ({ status: 401, code: "invalid_credentials" });
    expect((await cli(line)).exit).toBe(EXIT_REFUSED);
    for (const more of ["--json", "--no-wait", "--max-wait 5", "--again", "https://example.com/a.docx"])
      expect(await cli(`${line} ${more}`)).toMatchObject({ exit: EXIT_USAGE, err: expect.stringContaining("--watch") });
    expect((await cli("convert in/*.docx --to pdf --watch")).err).toContain("--watch needs a folder for the results");
    expect((await cli("convert in --to pdf --out in --watch")).err).toContain("--watch needs a folder of its own");
    expect((await cli("convert nowhere --to pdf --out out --watch")).exit).toBe(EXIT_USAGE);
  });
});

describe("how far it is", () => {
  const screen = (width?: number) => {
    let text = "";
    const stderr = (more: string) => {
      text += more;
    };
    return { stdout: () => {}, stderr, width: () => width, text: () => text };
  };

  it("guesses from what was done in this run, without the time in which it had to wait", () => {
    let now = 0;
    const progress = new Progress(screen(), () => now);
    Object.assign(progress, { total: 4812, kept: 100 });
    progress.start();
    expect(progress.text()).toBe("100 done   0 running   4,812 left");
    Object.assign(progress, { done: 1203, failed: 3, running: 8 });
    now = 10 * 60_000;
    expect(progress.text()).toBe("1,303 done   3 failed   8 running   about 30 minutes left");
    progress.rest(true);
    now += 60 * 60_000;
    expect(progress.text()).toContain("3,606 left");
    progress.rest(false);
    expect(progress.text()).toContain("about 30 minutes left");
    // Nor does a quiet night count.
    progress.running = 0;
    now += 8 * 60 * 60_000;
    progress.running = 8;
    expect(progress.text()).toContain("about 30 minutes left");
    progress.stop();
  });

  it("says how many requests are tried again, until each of them has ended", () => {
    const progress = new Progress(screen());
    Object.assign(progress, { total: 30, running: 8 });
    const about = { run: 1, call: "POST /v1/tools/convert", host: "api.test", ms: 5 };
    const retry = { ...about, type: "retry", attempt: 2, reason: "connection_lost", wait_ms: 1000 } as const;
    for (const call_id of [1, 2, 2]) progress.hear({ ...retry, call_id });
    expect(progress.text()).toBe("0 done   8 running   2 trying again   30 left");
    for (const call_id of [1, 2, 3]) progress.hear({ ...about, type: "call", call_id, attempts: 2 });
    expect(progress.text()).toBe("0 done   8 running   30 left");
  });

  it("hears from the library itself that a request is tried again", async () => {
    await put(["one.docx", "two.docx"]);
    let lost = 0;
    const heard: string[] = [];
    const real = Progress.prototype.hear;
    vi.spyOn(Progress.prototype, "hear").mockImplementation(function (this: Progress, event) {
      real.call(this, event);
      if (event.type === "retry") heard.push(this.text());
    });
    const { fetch } = api;
    vi.spyOn(api, "fetch").mockImplementation((...given: Parameters<typeof fetch>) => {
      if (`${given[0]}`.includes("/v1/tools/convert") && given[1]?.method === "POST" && ++lost === 1)
        throw new TypeError("fetch failed");
      return fetch.apply(api, given);
    });
    const { exit } = await fast(() => cli("convert one.docx two.docx --to pdf --out out"));
    expect(exit).toBe(0);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toContain("1 trying again");
  });

  it("does not renew its line between the lines of the library's own log", async () => {
    await put(["one.docx", "two.docx"]);
    const { fetch } = api;
    vi.spyOn(api, "fetch").mockImplementation(async (...given: Parameters<typeof fetch>) => {
      if (given[1]?.method === "POST") await sleep(400); // the line comes four times a second
      return fetch.apply(api, given);
    });
    const renews = async (out: string, env?: Record<string, string>) =>
      (await cli(`convert one.docx two.docx --to pdf --out ${out}`, { width: 80, ...(env && { env }) })).err.includes(
        "\u001b[2K",
      );
    // Windows leaves a space there: set NOVITORA_LOG=debug && novitora ...
    expect(await Promise.all([renews("a"), renews("b", { NOVITORA_LOG: "Debug " })])).toEqual([true, false]);
  });

  it("renews one line on a terminal, and writes one a minute into a log", () => {
    vi.useFakeTimers();
    const [terminal, log] = [screen(20), screen()];
    for (const one of [terminal, log]) {
      const progress = new Progress(one);
      Object.assign(progress, { total: 30, running: 8 });
      progress.start();
      progress.start();
      const around = progress.around(one);
      vi.advanceTimersByTime(250);
      around.stderr("a message\n");
      vi.advanceTimersByTime(60_000);
      progress.stop();
      vi.advanceTimersByTime(60_000);
    }
    vi.useRealTimers();
    expect(log.text()).toBe("a message\nnovitora: 0 done, 8 running, 30 left\n");
    const [clear, drawn] = ["\r\u001b[2K", "0 done   8 running "];
    expect(terminal.text().startsWith(`${clear}${drawn}${clear}a message\n${clear}${drawn}`)).toBe(true);
    expect(terminal.text().endsWith(clear)).toBe(true);
  });
});

describe("flags that do not go together", () => {
  const record = "--record does not go with";
  const watch = "--watch does not go with";
  it.each([
    ["in --exclude x --exclude", " ", "--exclude is empty. Is a variable not set?"],
    ["in --record", " ", "--record is empty. Is a variable not set?"],
    ["in --record r --no-wait", "", `${record} --no-wait: it writes down how each file ended.`],
    ["in/a.docx --record r --out -", "", `${record} --out -: what went into a pipe is not here the next time.`],
    ["in --watch --no-wait", "", `${watch} --no-wait: it waits for each result.`],
    ["in --watch --max-wait 5", "", `${watch} --max-wait: it waits for each result.`],
    ["in --watch --json", "", `${watch} --json: a list has an end. --record writes a line for each file.`],
    ["in --watch --together", "", `${watch} --together: nobody knows when all files are there.`],
    ["in --watch --again", "", `${watch} --again: it converts what is new, and that once.`],
    ["--watch", "", "--watch looks at folders and patterns. Say which."],
    ["in http://a.test/a.docx --watch", "", "--watch looks at folders and patterns. Say which."],
    ["in HTTPS://a.test/a.docx --watch", "", "--watch looks at folders and patterns. Say which."],
    ["- --watch", "", "--watch looks at folders and patterns. Say which."],
    ["file_Ab12 --watch", "", "--watch looks at folders and patterns. Say which."],
    ["job_Ab12 --watch", "", "--watch looks at folders and patterns. Say which."],
  ])("%s%s", async (line, more, why) => {
    await put(["in/a.docx"]);
    const { exit, err } = await cli([...`convert ${line}`.split(" "), ...(more ? [more] : []), "--to", "pdf"]);
    expect({ exit, first: err.split("\n")[0] }).toEqual({ exit: EXIT_USAGE, first: `novitora: ${why}` });
    expect(api.starts).toHaveLength(0);
  });

  it("takes a folder whose name only looks like a pipe, a link or an id", async () => {
    const names = ["in-", "file_ab.d", "my-file_ab", "file_a-b"];
    await put(names.map((name) => `${name}/a.docx`));
    for (const name of names)
      expect(await cli(`convert ${name} --to pdf --out out --watch --dry-run`)).toMatchObject({ exit: EXIT_OK });
  });
});

describe("what the line about the cost says", () => {
  const costLine = async (more: string, credits: number | null, test = false) => {
    api.account = { test, credits: { available: credits, held: 0 }, caller: { caps: [] } };
    return (await cli(`convert in --to pdf --out out --dry-run${more}`)).err;
  };
  it("names a limit only when that stops it, and never for a test key", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    const two = "novitora: 2 files, 30 bytes. At least 2 credits.";
    expect(await costLine("", 2)).toBe(`${two} You have 2.\n`);
    expect(await costLine("", 1)).toBe(`${two} You have 1. That is not enough for all of them.\n`);
    expect(await costLine(" --max-credits 2", 9)).toBe(`${two} You have 9.\n`);
    expect(await costLine(" --max-credits 1", 9)).toBe(`${two} You have 9. --max-credits stops it at 1.\n`);
    expect(await costLine(" --max-credits 1", null, true)).toBe(
      "novitora: 2 files, 30 bytes. A test key pays nothing.\n",
    );
  });

  it("counts jobs where there are no files, and says when nothing would be paid", async () => {
    expect((await cli("run capture-webpage --option url=https://a.test --out a.png --dry-run")).err).toBe(
      "novitora: 1 job. At least 1 credit. You have 5.\n",
    );
    await put(["in/a.docx", "in/b.docx", "out/a.pdf", "out/b.pdf"]);
    expect((await cli("convert in --to pdf --out out --dry-run")).err).toContain(
      "novitora: Nothing would be started, so nothing would be paid.\n",
    );
    // With --overwrite nothing is in the way, and a job that is only started has no place to look at.
    for (const more of ["--overwrite", "--no-wait"])
      expect((await cli(`convert in --to pdf --out out --dry-run ${more}`)).err).toContain("At least 2 credits.");
  });
});

describe("what --json says about each file", () => {
  const listed = async (line: string | string[]) => JSON.parse((await cli(line)).out) as Record<string, unknown>[];
  it("how big it was, also behind a link, and the result beside it", async () => {
    await put(["a.docx"], "12345");
    const [own] = await listed("convert a.docx --to pdf --out a.pdf --json");
    expect(own).toMatchObject({ input_bytes: 5, output_bytes: 11, status: "succeeded", error: null });
    const [link] = await listed("convert https://a.test/b.docx --to pdf --out b.pdf --json");
    expect(link).toMatchObject({ input_bytes: 1000, credits: 1 });
    const { fetch } = api;
    // Of very many files a job names only the first.
    const more: typeof fetch = async (address, init) => {
      const answer = await fetch(address, init);
      if (!String(address).includes("/v1/")) return answer;
      const text = (await answer.text()).replaceAll('"input_count":1', '"input_count":2');
      return new Response(text, answer);
    };
    Object.assign(api, { fetch: more });
    const [many] = await listed("convert https://a.test/c.docx --to pdf --out c.pdf --json");
    expect(many).toMatchObject({ input_bytes: null });
    const [none] = await listed("run capture-webpage --option url=https://a.test --out d.png --json");
    expect(none).toMatchObject({ input_bytes: null, inputs: [] });
  });

  it("what an earlier run found out, asked for whole", async () => {
    await put(["in/a.pdf", "in/b.pdf"]);
    const line = "run ocr-pdf in --out out --json";
    const first = await listed(line);
    const second = await listed(line);
    expect(second.map(({ data }) => data)).toEqual([{ page_count: 1 }, { page_count: 1 }]);
    expect(second.map(({ outputs }) => outputs)).toEqual(first.map(({ outputs }) => outputs));
    expect(api.paid).toBe(2);
  });

  it("why it was not sent", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    const dear = await listed("convert in --to pdf --out out --max-credits 1 --concurrency 1 --json");
    const message = "Not done, because --max-credits 1 leaves too little for it.";
    expect(dear.map(({ error }) => error)).toEqual([null, { message, code: null, param: null, request_id: null }]);
    api = new Api();
    api.onStart = () => ({ status: 401, code: "invalid_credentials" });
    const shut = await listed("convert in --to pdf --out two --concurrency 1 --json");
    expect(shut.map(({ error }) => (error as { message: string }).message)[1]).toBe(
      "Not sent, because another file failed for a reason that holds for all.",
    );
  });
});

describe("what a line of the record holds", () => {
  const line = "convert in --to pdf --out out --record run.jsonl --concurrency 1";
  it("how it ended, with the result or the reason", async () => {
    await put(["in/a.docx", "in/damaged.docx"]);
    expect((await cli(line)).err).toContain("1 of 2 files done, 1 failed.");
    const [good, bad] = (await record()).sort((a, b) => a.inputs[0].name.localeCompare(b.inputs[0].name));
    expect(good).toMatchObject({ status: "succeeded", job_id: "job_1", credits: 1, warnings: [], error: null });
    expect(good.outputs).toEqual([{ path: expect.stringMatching(/a\.pdf$/), size: 11 }]);
    expect(good.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(good.inputs[0]).toEqual({
      path: expect.stringMatching(/a\.docx$/),
      name: "a.docx",
      sha256: createHash("sha256").update("about in/a.docx").digest("hex"),
    });
    expect(bad).toMatchObject({ status: "failed", outputs: [], error: { code: "file_damaged" } });
    // A tool that makes files found nothing out, and nothing was found out about one that failed.
    expect(["data" in good, "data" in bad]).toEqual([false, false]);
    expect(Object.keys(bad.error)).toEqual(["code", "message"]);
  });

  it("which file could not be read any more", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    api.onStart = () => {
      rmSync(join(dir, "in/b.docx"), { force: true });
      return undefined;
    };
    const { exit } = await cli(line);
    const failed = (await record()).filter(({ status }) => status === "failed");
    expect({ exit, inputs: failed.map(({ inputs }) => inputs) }).toEqual({
      exit: EXIT_FAILED,
      inputs: [[{ path: expect.stringMatching(/b\.docx$/), name: "", sha256: "" }]],
    });
    expect(failed[0]).toMatchObject({ tool: "convert", options: "", job_id: null, credits: null });
  });

  it("stops when it cannot be written, or the next run would pay again", async () => {
    await put(["in/a.docx", "in/b.docx", "in/c.docx"]);
    vi.spyOn(RunRecord.prototype, "write").mockRejectedValue(new Error("the disk is full"));
    const { exit, err } = await cli(line);
    expect({ exit, sent: sent(), told: err.match(/The record cannot be written: the disk is full/g)?.length }).toEqual({
      exit: EXIT_FAILED,
      sent: ["a.docx"],
      told: 1,
    });
    expect(err).toContain("1 of 3 files done, 1 failed, 2 not sent, because the answer would be the same.");
  });

  it("counts what it knows, one or many, and what else is here", async () => {
    await put(["in/a.docx"]);
    await cli(line);
    expect((await cli(line)).err).toContain(
      "novitora: 1 file is done already in run.jsonl, so nothing was sent for it.\n",
    );
    await put(["in/b.docx"]);
    await cli(line);
    expect((await cli(line)).err).toContain(
      "novitora: 2 files are done already in run.jsonl, so nothing was sent for them.\n",
    );
    const plain = line.replace(" --record run.jsonl", "");
    expect((await cli(plain)).err).toContain(
      "novitora: 2 results were here already, so nothing was sent for them. --again --overwrite makes them anew.\n",
    );
    expect((await cli(plain.replace("in", "in/a.docx"))).err).toContain(
      "novitora: 1 result was here already, so nothing was sent for it. --again --overwrite makes it anew.\n",
    );
    expect(api.paid).toBe(2);
  });
});

describe("Ctrl-C", () => {
  const stopped = async (line: string, isThere: () => void) => {
    const stop = new AbortController();
    const running = cli(line, { signal: stop.signal });
    await vi.waitFor(isThere, 5000);
    stop.abort();
    return running;
  };
  it("counts the jobs that go on, and says what the same command does next", async () => {
    await put(["in/1-slow.docx", "in/2-slow.docx"]);
    const runs = (count: number) => () => expect(api.jobs.size).toBe(count);
    const both = await stopped("convert in --to pdf --out out", runs(2));
    expect(both).toMatchObject({ exit: EXIT_STOPPED });
    expect(both.err).toContain(
      "novitora: stopped, 0 of 2 files done. 2 jobs go on without you. The same command goes on from here, and nothing is paid twice.\n",
    );
    const anew = await stopped("convert in --to pdf --out out --again", runs(4));
    expect(anew.err).toContain(
      "novitora: stopped, 0 of 2 files done. With --again the same command begins anew, and costs again.\n",
    );
    const link = await stopped("convert https://a.test/slow.docx --to pdf --out a.pdf", runs(5));
    expect(link.err).toContain(
      "novitora: stopped, 0 of 1 file done. The same command goes on from here, but it reads links anew, and that costs again.\n",
    );
    expect(link.err).toContain("goes on as job_5. Get it with: novitora jobs wait job_5");
  });
});

describe("what --watch does with a file that", () => {
  const during = async (line: string, work: () => Promise<void>) => {
    const stop = new AbortController();
    const running = cli(line, { signal: stop.signal });
    try {
      await work();
    } finally {
      stop.abort();
    }
    return running;
  };
  const made = async () => (await readdir(join(dir, "out")).catch(() => [])).sort();
  const line = "convert in --to pdf --out out --watch";

  it("has changed: it is new work, and the new result takes the place of the old one", async () => {
    await put(["in/a.docx"], "one");
    const { err } = await during(`${line} --overwrite`, async () => {
      await vi.waitFor(async () => expect(await made()).toEqual(["a.pdf"]), 5000);
      await put(["in/a.docx"], "another");
      await vi.waitFor(async () => expect(await readFile(join(dir, "out/a.pdf"), "utf8")).toContain("job_2"), 5000);
    });
    expect({ made: await made(), paid: api.paid }).toEqual({ made: ["a.pdf"], paid: 2 });
    expect(err).toContain("novitora: Looking for new files. Ctrl-C stops it.\n");
    expect(err).toContain("novitora: stopped, 2 of 2 files done.");
  });

  it("is gone before its turn comes: it is no failure and does not count", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    api.onStart = () => {
      rmSync(join(dir, "in/b.docx"), { force: true });
      return undefined;
    };
    const { err } = await during(`${line} --concurrency 1`, async () => {
      await vi.waitFor(async () => expect(await made()).toEqual(["a.pdf"]), 5000);
      await sleep(300);
      // It comes back, and is done then.
      api.onStart = () => undefined;
      await put(["in/b.docx"]);
      await vi.waitFor(async () => expect(await made()).toEqual(["a.pdf", "b.pdf"]), 5000);
    });
    expect(err).toContain("novitora: stopped, 2 of 2 files done.");
    expect(err).not.toContain("ENOENT");
  });

  it("does not go with another one: it is told about, and those that fit are done", async () => {
    await put(["one/a.docx"]);
    const both = "convert one/*.docx two/*.docx --to pdf --out out --watch";
    const { err } = await during(both, async () => {
      await vi.waitFor(async () => expect(await made()).toEqual(["a.pdf"]), 5000);
      await put(["two/a.docx", "two/b.docx"]);
      await vi.waitFor(async () => expect(await made()).toEqual(["a.pdf", "b.pdf"]), 5000);
      await sleep(200);
    });
    expect(err).toContain("The results of one/a.docx and two/a.docx would have the same names in out");
    expect(err).toContain("novitora: stopped, 2 of 3 files done.");
    expect(api.paid).toBe(2);
  });

  it("works while others wait for a lane, and ends when the work is over", async () => {
    await put(["in/a.docx", "in/b.docx", "in/c.docx"]);
    api.looks = 2;
    await during(`${line} --concurrency 1`, async () => {
      await vi.waitFor(async () => expect(await made()).toHaveLength(1), 5000);
      await put(["in/d.docx", "in/e.docx"]);
      await vi.waitFor(async () => expect(await made()).toHaveLength(5), 9000);
    });
    expect({ most: api.most, paid: api.paid }).toEqual({ most: 1, paid: 5 });
  });
});

describe("work that is there already", () => {
  const listOf = () => api.requests.filter(({ method, url }) => method === "GET" && url.pathname === "/v1/jobs");

  it("is done anew when one of its files is gone, or all of them are", async () => {
    await put(["a.pdf", "b.pdf"]);
    const line = "run ocr-pdf a.pdf b.pdf --out out";
    await cli(line);
    await rm(join(dir, "out"), { recursive: true });
    // A day later. Of the first job one file is still named, the second one names none any more.
    api.forgetFiles();
    const [first, second] = [...api.jobs.values()];
    Object.assign(first?.outputs[1] ?? {}, { status: "ready" });
    Object.assign(second ?? {}, { outputs: [], output_count: 0, expires_at: new Date(Date.now() - 1).toISOString() });
    expect(await cli(line)).toMatchObject({ exit: EXIT_OK });
    expect({ paid: api.paid, files: (await readdir(join(dir, "out"))).sort() }).toEqual({
      paid: 4,
      files: ["a.pdf", "b.pdf"],
    });
  });

  it("gives what was found once more, as long as the API has it", async () => {
    await put(["a.pdf", "b.pdf"]);
    const line = "run file-info a.pdf b.pdf --concurrency 1";
    const { out } = await cli(line);
    expect(await cli(line)).toMatchObject({ exit: EXIT_OK, out });
    expect(api.starts).toHaveLength(2);
    // Then the record of the job is there, and what it found is not.
    api.forgetFiles();
    const anew = out.replace("job_1", "job_3").replace("job_2", "job_4");
    expect(await cli(line)).toMatchObject({ exit: EXIT_OK, out: anew });
    expect(api.starts).toHaveLength(4);
  });

  it("begins anew when its job was deleted a moment ago, and only then", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    await cli("convert in --to pdf --out one");
    const refuse = (status: number, code: string) => {
      api.onCall = ({ pathname }) => (/\/jobs\/job_\d+$/.test(pathname) ? { status, code } : undefined);
    };
    refuse(403, "missing_scope");
    expect((await cli("convert in --to pdf --out two")).exit).toBe(EXIT_REFUSED);
    expect(api.starts).toHaveLength(2);
    refuse(404, "not_found");
    await cli("convert in --to pdf --out two");
    expect(api.starts).toHaveLength(4);
  });

  it("is looked for as far back as it can be", async () => {
    await put(Array.from({ length: 11 }, (_, at) => `in/${at}.docx`));
    const line = "convert in --to pdf --out out";
    const days = () => {
      const [list] = listOf().slice(-1);
      return Math.round((Date.now() - Date.parse(list?.url.searchParams.get("created_after") ?? "")) / 86_400_000);
    };
    await cli(line);
    expect(days()).toBe(4);
    // A result lies there, and it can be as old as a record of the API.
    await cli(line);
    expect(days()).toBe(91);
    expect(api.paid).toBe(11);
  });

  it("needs a key that may read it only where a result lies", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    api.onCall = ({ pathname }) => (pathname === "/v1/jobs" ? { status: 401, code: "x" } : undefined);
    expect((await cli("convert in --to pdf --out out")).exit).toBe(EXIT_OK);
    expect((await cli("convert in --to pdf --out out")).exit).toBe(EXIT_REFUSED);
    expect(api.starts).toHaveLength(2);
  });

  it("is listed although its record cannot be read whole", async () => {
    await put(["in/a.docx", "in/b.docx"]);
    const line = "convert in --to pdf --out out --json";
    const { out } = await cli(line);
    api.onCall = ({ pathname }) => (/\/jobs\/job_\d+$/.test(pathname) ? { status: 404, code: "x" } : undefined);
    const again = await cli(line);
    expect({ exit: again.exit, out: JSON.parse(again.out) }).toEqual({ exit: EXIT_OK, out: JSON.parse(out) });
  });
});

describe("--dry-run", () => {
  it("lists what would be made, what is here, and what is in the way", async () => {
    await put(["in/a.docx"]);
    await cli("convert in/a.docx --to pdf --out out");
    await put(["in/b.docx", "in/c.docx", "out/c.pdf"]);
    const line = "convert in --to pdf --out out --dry-run";
    const { exit, out, err } = await cli(`${line} --json`);
    const listed = JSON.parse(out) as { outputs: string[]; output_bytes: number | null; error: unknown }[];
    expect(listed.map((one) => one.outputs.map((path) => basename(path)))).toEqual([["a.pdf"], ["b.pdf"], ["c.pdf"]]);
    // Nothing was made, so nobody knows how big it is.
    expect(listed.map(({ output_bytes }) => output_bytes)).toEqual([null, null, null]);
    expect(listed.map(({ error }) => error !== null)).toEqual([false, false, true]);
    expect({ exit, told: err.match(/c\.pdf/g)?.length }).toEqual({ exit: EXIT_FAILED, told: 1 });
    expect(await cli(`${line} --overwrite`)).toMatchObject({
      exit: EXIT_OK,
      out: "out/a.pdf\nout/b.pdf\nout/c.pdf\n",
    });
    expect(await cli("run file-info in/a.docx --dry-run")).toMatchObject({ exit: EXIT_OK, out: "" });
    expect((await cli("convert https://a.test/x.docx --to pdf --out out --dry-run")).exit).toBe(EXIT_OK);
    expect(api.starts).toHaveLength(1);
  });

  it("reads a record that another run is writing", async () => {
    await put(["in/a.docx"]);
    const held = await lock(join(dir, "run.jsonl.lock"), new AbortController().signal);
    const line = "convert in --to pdf --out out --record run.jsonl";
    expect((await cli(`${line} --dry-run`)).exit).toBe(EXIT_OK);
    await held?.release();
    expect(await readdir(dir)).toEqual(["in"]);
  });

  it("asks for each price once, and only where the formats decide it", async () => {
    await put(["in/a.docx", "in/b.docx", "in/c.md"]);
    const prices = () =>
      api.requests.flatMap(({ url }) => {
        const from = url.pathname.startsWith("/v1/tools/") && url.searchParams.get("from_format");
        return from ? [from] : [];
      });
    await cli("convert in --to pdf --out out --dry-run --max-credits 9");
    expect(prices().sort()).toEqual(["docx", "md"]);
    api.requests.length = 0;
    await cli("run file-info in --dry-run");
    expect(prices()).toEqual([]);
    const links = "https://a.test/a.md https://a.test/b.md";
    expect((await cli(`convert ${links} --to pdf --out out --dry-run`)).err).toContain("At least 4 credits.");
    expect(prices()).toEqual(["md"]);
  });
});

describe("what the record says of each input", () => {
  const inputs = async () => (await record()).map((one) => one.inputs);
  it("a link stands there without its address, an id as it is, and a file beside it with its field", async () => {
    await cli("convert https://a.test/a.docx --to pdf --out a.pdf --record run.jsonl");
    expect(await inputs()).toEqual([[{ path: "a link", name: "", sha256: "" }]]);
    await rm(join(dir, "run.jsonl"));
    await cli("run file-info file_Ab12 --record run.jsonl");
    expect(await inputs()).toEqual([[{ path: "file_Ab12", name: "file_Ab12", sha256: "" }]]);
    await rm(join(dir, "run.jsonl"));
    await put(["film.mp4", "film.srt"]);
    await cli("run add-subtitles film.mp4 --file subtitles=film.srt --out x.mp4 --record run.jsonl");
    expect((await inputs())[0].map(({ field, name }: { field?: string; name: string }) => [field, name])).toEqual([
      [undefined, "film.mp4"],
      ["subtitles", "film.srt"],
    ]);
  });

  it("what was found behind a link, without the links in it, and nothing about a start that was refused", async () => {
    api.facts = { format: "pdf", source: "https://a.test/secret" };
    await cli("run file-info https://a.test/a.pdf --record run.jsonl");
    expect((await record())[0].data).toEqual({ format: "pdf", source: "a link" });
    await rm(join(dir, "run.jsonl"));
    api.onStart = () => ({ status: 422, code: "unknown_option" });
    await cli("run file-info https://a.test/b.pdf --record run.jsonl");
    const [line] = await record();
    expect(line).toMatchObject({ status: "failed", job_id: null, credits: null, warnings: [], outputs: [] });
    expect("data" in line).toBe(false);
  });
});

describe("the limit for all files together", () => {
  it("is shared by those that work at the same time", async () => {
    await put(["in/a.pdf", "in/b.pdf", "in/c.pdf", "in/d.pdf"]);
    await cli("run read-statement in --out out --max-credits 8 --concurrency 2");
    // Two at a time, so the first one gets a half, whenever it arrives.
    expect(api.starts.map(({ options }) => Number(options.max_credits))).toContain(4);
    expect(api.paid).toBe(4);
  });
});

describe("--watch by itself", () => {
  it("ends with the reason when something holds for all, and says of a kind of file only once", async () => {
    await put(["in/a.docx", "in/1.xyz", "in/2.xyz"]);
    const stop = new AbortController();
    const running = cli("convert in --to pdf --out out --watch", { signal: stop.signal });
    await vi.waitFor(async () => expect(await readdir(join(dir, "out"))).toEqual(["a.pdf"]), 5000);
    await put(["in/b.docx", "in/3.xyz"]);
    await vi.waitFor(async () => expect(await readdir(join(dir, "out"))).toHaveLength(2), 5000);
    await sleep(100);
    stop.abort();
    expect((await running).err.match(/left out/g)).toHaveLength(1);
    // Nobody stops this one: it ends by itself.
    await put(["in/c.docx"]);
    api.onCall = ({ pathname }) => (pathname === "/v1/jobs" ? { status: 404, code: "gone_for_good" } : undefined);
    const broken = await cli("convert in --to pdf --out two --watch --max-credits 9");
    expect({ exit: broken.exit, isTold: broken.err.includes("about gone_for_good") }).toEqual({
      exit: EXIT_FAILED,
      isTold: true,
    });
  });
});

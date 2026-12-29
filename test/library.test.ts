// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, type RecordLine, type Result, type RunOptions, run } from "../src/index.js";
import { isWhole } from "../src/results.js";
import { Api } from "./api.js";

// What only a program can ask for that calls `run()` itself, as our GitHub Action does.

let dir: string;
let api: Api;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "novitora-cli-library-")));
  api = new Api();
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const call = async (line: string, options: RunOptions = {}) => {
  let out = "";
  let err = "";
  const exit = await run([...line.split(" "), "--json"], {
    client: { fetch: api.fetch as typeof fetch },
    io: {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      width: () => undefined,
    },
    env: { NOVITORA_API_KEY: "nvt_test_eu_x", NOVITORA_BASE_URL: "https://api.test" },
    cwd: dir,
    ...options,
  });
  return { exit, err, results: (out ? JSON.parse(out) : undefined) as Result[] | undefined };
};
const put = async (name: string, content: string) => {
  await mkdir(dirname(join(dir, name)), { recursive: true });
  await writeFile(join(dir, name), content);
};

describe("restore", () => {
  const line = "convert in --to pdf --out out --record run.jsonl";
  const restore = async ({ outputs }: RecordLine) =>
    outputs.map(({ path }) => ({ name: basename(path), path: join(dir, "kept", basename(path)) }));

  /** Three files are done, and their results lie elsewhere. */
  const begin = async () => {
    for (const name of ["a", "b", "c"]) await put(`in/${name}.docx`, `about ${name}`);
    await call(line);
    await rename(join(dir, "out"), join(dir, "kept"));
    api.starts.length = 0;
  };

  it("puts back what has not changed and pays only for the rest", async () => {
    await begin();
    const kept = await readFile(join(dir, "kept/a.pdf"), "utf8");
    await put("in/b.docx", "something new");
    const { exit, results } = await call(line, { restore });
    expect(exit).toBe(EXIT_OK);
    expect(results?.map((one) => one.from_record)).toEqual([true, false, true]);
    expect(api.starts).toHaveLength(1);
    expect(await readFile(join(dir, "out/a.pdf"), "utf8")).toBe(kept);
    expect(results?.[0]).toMatchObject({ input_bytes: 7, output_bytes: kept.length });
    expect(results?.[1]).toMatchObject({ input_bytes: 13 });
  });

  it("finds what was done in another folder that is still there, as on a computer with two runners", async () => {
    await begin();
    const other = "convert second --to pdf --out out --record run.jsonl";
    for (const name of ["a", "b"]) await put(`second/${name}.docx`, `about ${name}`);
    const { exit, results } = await call(other, { restore });
    expect({ exit, starts: api.starts.length }).toEqual({ exit: EXIT_OK, starts: 0 });
    expect(results?.map((one) => one.from_record)).toEqual([true, true]);
    expect(await readFile(join(dir, "out/b.pdf"))).toEqual(await readFile(join(dir, "kept/b.pdf")));
  });

  it("does the work anew when a file is lost, and replaces nothing that nobody gave up", async () => {
    await begin();
    await put("out/c.pdf", "mine");
    const { results } = await call(line, {
      restore: async (one) => (one.inputs[0]?.name === "a.docx" ? undefined : restore(one)),
    });
    expect(results?.map((one) => one.from_record)).toEqual([false, true, false]);
    expect(results?.[2]?.error?.message).toContain("exists. Pass --overwrite");
    expect(await readFile(join(dir, "out/c.pdf"), "utf8")).toBe("mine");
  });

  it("pays for nothing that has no place, and for nothing that a copy has only a part of", async () => {
    const each = "run split-pdf 3-pages.pdf --each --out out --record run.jsonl";
    await put("3-pages.pdf", "about it");
    const [made] = (await call(each)).results ?? [];
    expect(made?.outputs.length).toBeGreaterThan(1);
    await rename(join(dir, "out"), join(dir, "kept"));
    api.starts.length = 0;
    const [first = "", second = ""] = made?.outputs ?? [];
    // Its place is taken, and nobody can know that from the command line alone.
    await put(`out/${basename(first)}`, "mine");
    const taken = await call(each, { restore });
    expect(taken.exit).toBe(EXIT_FAILED);
    expect(taken.results?.[0]?.error?.message).toContain("exists. Pass --overwrite");
    expect(api.starts).toHaveLength(0);
    await rm(join(dir, "out"), { recursive: true });
    await writeFile(join(dir, "kept", basename(second)), "");
    const anew = await call(each, { restore });
    expect(anew).toMatchObject({ exit: EXIT_OK, results: [{ from_record: false }] });
    expect(await readFile(second, "utf8")).not.toBe("");
  });

  it("says what is wrong in the words of any other failure, and pays for the others", async () => {
    await put("a.docx", "about a");
    await call("convert a.docx --to pdf --out out --record run.jsonl");
    await rename(join(dir, "out"), join(dir, "kept"));
    await put("out", "a file, not a folder");
    api.starts.length = 0;
    const both = "convert a.docx b.docx --to pdf --out out --record run.jsonl";
    await put("b.docx", "about b");
    expect((await call(both, { restore })).exit).toBe(EXIT_USAGE);
    expect(api.starts).toHaveLength(0);
    await rm(join(dir, "out"));
    await put("out/a.pdf", "mine");
    const { exit, err, results } = await call(both, { restore });
    expect({ exit, done: results?.map((one) => one.error === null) }).toEqual({
      exit: EXIT_FAILED,
      done: [false, true],
    });
    expect(err).toMatch(/a\.pdf exists\. Pass --overwrite/);
    expect(err).toContain("1 of 2 files done, 1 failed.");
    // The record still knows the file, so that nobody pays for it once its place is free.
    await rm(join(dir, "out/a.pdf"));
    api.starts.length = 0;
    const later = await call(both.replace(" b.docx", ""), { restore });
    expect(later).toMatchObject({ exit: EXIT_OK, results: [{ from_record: true }] });
    expect(api.starts).toHaveLength(0);
  });

  it("takes no copy for another one with a similar name, and a store that fails for one that is empty", async () => {
    await put("1.pdf", "about");
    await put("11.pdf", "");
    const copies = ["1.pdf", "11.pdf"].map((name) => ({ name, path: join(dir, name) }));
    const outputs = copies.map(({ name }) => ({ path: `/before/out/${name}`, size: 5 }));
    expect(await isWhole(copies, outputs)).toBe(false);
    await put("11.pdf", "other");
    expect(await isWhole(copies, outputs)).toBe(true);
    await begin();
    const { exit, err } = await call(line, { restore: () => Promise.reject(new Error("gone")) });
    expect({ exit, paid: api.starts.length }).toEqual({ exit: EXIT_OK, paid: 3 });
    expect(err).toContain("3 files");
  });

  it("asks for no files where there were none, and tells with --dry-run that nothing would be paid", async () => {
    await put("a.pdf", "about a");
    const facts = "run file-info a.pdf --record facts.jsonl";
    await call(facts);
    const lost = { restore: async () => undefined };
    expect((await call(facts, lost)).results).toMatchObject([{ from_record: true }]);
    await begin();
    expect((await call(`${line} --dry-run`, { restore })).err).toContain("nothing would be paid");
    expect(api.starts).toHaveLength(0);
  });
});

describe("the sizes", () => {
  it("come from the job when only that has read the file", async () => {
    const { results } = await call("convert https://example.com/a.docx --to pdf --out out");
    expect(results).toMatchObject([{ input_bytes: 1000 }]);
  });
});

describe("nothingFound", () => {
  const none = "convert old/*.docx more/x.docx";
  it("is told what found nothing, and the others are done", async () => {
    await put("in/a.docx", "about a");
    const told: string[] = [];
    const nothingFound = (text: string) => told.push(text);
    const { exit, results } = await call(`${none} in --to pdf --out out`, { nothingFound });
    expect({ exit, done: results?.length }).toEqual({ exit: EXIT_OK, done: 1 });
    expect(told).toEqual([expect.stringContaining('"old/*.docx"'), expect.stringContaining(join("more", "x.docx"))]);
    api.starts.length = 0;
    expect(await call(`${none} --to pdf --out out`, { nothingFound })).toMatchObject({ exit: EXIT_OK, results: [] });
    const together = "run merge-pdf old/*.pdf --together --out all.pdf";
    expect(await call(together, { nothingFound })).toMatchObject({ exit: EXIT_OK, results: [] });
    expect(api.starts).toHaveLength(0);
  });

  it("is an error when nobody asks", async () => {
    expect((await call(`${none} --to pdf --out out`)).exit).toBe(EXIT_USAGE);
  });
});

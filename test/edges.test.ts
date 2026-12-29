// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).

// The exact edges of what is sent, paid, read and told. Whole commands stand in `cli.test.ts`.
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { NovitoraError } from "@novitora/sdk/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT_FAILED, EXIT_OK, EXIT_REFUSED, EXIT_STOPPED, EXIT_USAGE, run } from "../src/index.js";
import { quotable } from "../src/inputs.js";
import { fieldsOf } from "../src/plan.js";
import { describe as told } from "../src/run.js";
import { sizesInZip } from "../src/zip.js";
import { Api } from "./api.js";

let dir: string;
let api: Api;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "novitora-cli-")));
  api = new Api();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** Runs a command line in the test's folder. Paths come back without that folder. */
const cli = async (line: string | string[], signal?: AbortSignal) => {
  const said = { out: "", err: "" };
  const exit = await run(typeof line === "string" ? line.split(" ") : line, {
    client: { fetch: api.fetch as typeof fetch },
    io: {
      stdout: (text) => {
        said.out += text;
      },
      stderr: (text) => {
        said.err += text;
      },
      stdin: async () => "",
    },
    env: { NOVITORA_API_KEY: "nvt_live_eu_topsecret", NOVITORA_BASE_URL: "https://api.test" },
    cwd: dir,
    ...(signal ? { signal } : {}),
  });
  const plain = (text: string) => text.replace(/\\\\?/g, "/").replaceAll(`${dir.replaceAll(sep, "/")}/`, "");
  return { exit, out: plain(said.out), err: plain(said.err) };
};
const put = async (...names: string[]) => {
  for (const name of names) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), `about ${name}`);
  }
};
const lines = (text: string) => text.split("\n").filter(Boolean).sort();
/** Changes what the API answers. */
const answers = (change: (body: Record<string, unknown>, request: Request) => unknown) => {
  const real = api.fetch;
  vi.spyOn(api, "fetch").mockImplementation(async (address, init) => {
    const request = new Request(address, init);
    const answer = await real(address, init);
    if (!answer.headers.get("content-type")?.includes("json") || answer.status === 204) return answer;
    const changed = change((await answer.json()) as Record<string, unknown>, request);
    return changed instanceof Response ? changed : Response.json(changed, { status: answer.status });
  });
};
const refuse = (status: number, code = "x") =>
  Response.json({ error: { code, message: `about ${code}`, request_id: "req_1" } }, { status });
/** What was asked, without the start and the tools. */
const asked = () =>
  api.requests
    .filter(({ method, url }) => method === "GET" && url.pathname.startsWith("/v1/jobs"))
    .map(({ url }) => url);

describe("a text that is shown", () => {
  it.each([
    ["http://example.com/x?y", "http://example.com/x…"],
    ["example.com:8080/x?y", "example.com:8080/x…"],
    ["//example.com/x?y", "//example.com/x…"],
    ["x?y=1", "x…"],
    ["https://me:hidden@example.com/x", "https://example.com/x"],
    // These are no links, so they stay as they are.
    ["folder/example.com/x?y", "folder/example.com/x?y"],
    ["a:b=c", "a:b=c"],
    ["C:\\a@b", "C:\\a@b"],
  ])("%s", (text, shown) => {
    expect(quotable(text)).toBe(shown);
  });
});

describe("what an argument stands for", () => {
  it.each([
    ["  ", "One of the files has an empty name"],
    ["https://", "One of the https:// links is not an address."],
    ["folder/https://b", "No file at"],
    ["ftp://a.b/c", "A link has to start with https://, not ftp://."],
    ["xfile_1", "No file at"],
    ["file_1-2", "No file at"],
    ["file_", "No file at"],
  ])("%j is refused", async (text, words) => {
    const { exit, err } = await cli(["convert", text, "--to", "pdf"]);
    expect(exit).toBe(EXIT_USAGE);
    expect(err).toContain(words);
    expect(api.starts).toHaveLength(0);
  });

  it("the id of a file is a thing of its own that never changes", async () => {
    const command = "convert file_12 file_34 --to pdf --out out/ --overwrite";
    api.nameOf = () => `${api.jobs.size}.pdf`;
    const first = await cli(command);
    expect({ exit: first.exit, saved: lines(first.out) }).toEqual({ exit: EXIT_OK, saved: ["out/1.pdf", "out/2.pdf"] });
    expect(new Set(api.starts.map(({ key }) => key)).size).toBe(2);
    await cli(command);
    expect(api.paid).toBe(2);
  });

  it("files that count the same stand in one order on every machine", async () => {
    await put("in/a1.pdf", "in/a001.pdf", "in/a10.pdf", "in/a01.pdf", "in/a2.pdf");
    expect((await cli("run merge-pdf in/ --out all.pdf")).exit).toBe(EXIT_OK);
    expect(api.starts[0]?.files.map(([, name]) => name)).toEqual([
      "a001.pdf",
      "a01.pdf",
      "a1.pdf",
      "a2.pdf",
      "a10.pdf",
    ]);
  });

  it("a pattern finds files, never what lies in a folder that fits it", async () => {
    await put("input/a.docx");
    expect((await cli("convert in* --to pdf")).err).toContain('No files match "in*".');
  });

  it("parentheses group only where they hold a choice", async () => {
    await put("(a).docx", "(b).docx", "a.docx");
    await cli("convert (@(a|b)).docx --to pdf");
    expect(api.starts.map(({ files }) => files[0]?.[1]).sort()).toEqual(["(a).docx", "(b).docx"]);
  });

  it("says what it leaves out of a folder", async () => {
    await put("in/a.docx", "in/b.zz");
    expect((await cli("convert in --to pdf --out out/")).err).toContain("1 file in in left out (.zz).");
    await put("in/README", "in/c.yy", "in/c.xx", "in/c.ww", "in/c.vv");
    const six = await cli("convert in --to pdf --out out/ --overwrite");
    expect(six.err).toContain("6 files in in left out (.vv, .ww, .xx, .yy, .zz, no ending).");
    await put("in/c.uu");
    const seven = await cli("convert in --to pdf --out out/ --overwrite");
    expect(seven.err).toContain("7 files in in left out (.uu, .vv, .ww, .xx, .yy, .zz, …).");
  });
});

describe("options", () => {
  const fields = (flags: object) => fieldsOf(flags as never, { EMPTY: "", SET: "a=b" }, async () => '{"a":1}');
  it("are read as they stand", async () => {
    expect(await fields({ to: "tar.GZ", from: ".Docx" })).toEqual({ to: "tar.gz", from_format: "docx" });
    expect(await fields({ option: [" a =b=c"], optionEnv: ["p=SET"], options: "-" })).toEqual({ a: "b=c", p: "a=b" });
  });
  it.each([
    [{ options: "[1]" }, "--options has to be a JSON object"],
    [{ options: "5" }, "--options has to be a JSON object"],
    [{ options: "null" }, "--options has to be a JSON object"],
    [{ options: '"x"' }, "--options has to be a JSON object"],
    [{ options: "{" }, "--options is not JSON."],
    [{ option: ["=6"] }, "--option needs a name and a value, such as --option every=6."],
    [{ option: ["a"] }, "--option needs a name and a value"],
    [{ optionEnv: ["x"] }, "--option-env needs a name and a value, such as --option-env password=PDF_PASSWORD."],
    [{ optionEnv: ["a=EMPTY"] }, "The environment variable EMPTY is empty or not set."],
  ])("%j is a slip", async (flags, words) => {
    await expect(fields(flags)).rejects.toThrow(words);
  });

  it.each([
    [
      "run split-pdf a.pdf --option a=1",
      "split-pdf has no option `a`. `novitora tools split-pdf` shows what it takes.",
    ],
    ['convert a.pdf --options {"to":null}', "Say with --to what to make"],
    ["run merge-pdf --out all.pdf", "Say which files"],
    ["run make-speech --option text=x --file file=a.pdf", "The files for `file` stand after the name of the tool"],
    ["run make-speech --option text=x --file files=a.pdf", "The files for `files` stand after the name of the tool"],
    ["run make-speech --option text=x --file nothing=a.pdf", "make-speech takes no file as `nothing`."],
    ["run add-subtitles a.pdf --file x", "such as --file subtitles=film.srt."],
    ["run split-pdf a.pdf b.pdf --each", "With --each and several files, say with --out where the results go."],
  ])("%s", async (line, words) => {
    await put("a.pdf", "b.pdf");
    const { exit, err } = await cli(line);
    expect(err).toContain(words);
    expect(exit).toBe(EXIT_USAGE);
    expect(api.starts).toHaveLength(0);
  });

  it("a tool that takes more than it says gets it", async () => {
    await put("a.pdf");
    answers((body) =>
      body.input_schema
        ? { ...body, input_schema: { ...(body.input_schema as object), additionalProperties: true } }
        : body,
    );
    expect((await cli("run split-pdf a.pdf --option newer=1")).exit).toBe(EXIT_OK);
    expect(api.starts[0]?.options).toMatchObject({ newer: "1" });
  });

  it("only `convert` is asked with its formats", async () => {
    await put("a.pdf");
    await cli("run split-pdf a.pdf --option to=png --option from_format=pdf");
    expect(api.requests[0]?.url.search).toBe("");
    await cli("convert a.pdf --to png --from pdf");
    expect(api.requests[1]?.url.search).toBe("?to=png&from_format=pdf");
  });

  it("only a format that does not fit is a slip of the command", async () => {
    await put("a.pdf");
    expect(await cli("convert a.pdf --to zz")).toMatchObject({ exit: EXIT_USAGE });
    answers(() => refuse(400));
    const { exit, err } = await cli("convert a.pdf --to png");
    expect(exit).toBe(EXIT_FAILED);
    expect(err).not.toContain("novitora formats");
  });

  it("one job takes as many files as the tool says", async () => {
    const links = (count: number) => Array.from({ length: count }, (_, n) => `https://a.test/${n}.pdf`);
    const merge = (count: number) => cli(["run", "merge-pdf", ...links(count), "--out", "all.pdf"]);
    for (const count of [1, 51]) expect((await merge(count)).err).toContain(`takes 2 to 50 files, not ${count}.`);
    expect((await merge(50)).exit).toBe(EXIT_OK);
  });
});

describe("what costs once, and what costs again", () => {
  it("the same options in another order are the same work", async () => {
    await put("a.docx");
    const all: [string, string][] = [
      ["to", "pdf"],
      ["dpi", "9"],
      ["password", "p"],
      ["from_format", "docx"],
    ];
    const as = (order: number[]) => JSON.stringify(Object.fromEntries(order.map((at) => all[at] as [string, string])));
    for (const order of [
      [0, 1, 2, 3],
      [3, 2, 1, 0],
      [1, 3, 0, 2],
    ])
      expect((await cli(["convert", "a.docx", "--options", as(order)])).exit).toBe(EXIT_OK);
    expect(api.starts).toHaveLength(1);
  });

  it("an option that holds more than one value counts with all of it", async () => {
    await put("a.png");
    const save = (quality: unknown) =>
      cli([
        "run",
        "compress-image",
        "a.png",
        "--out",
        "b.png",
        "--overwrite",
        "--options",
        JSON.stringify({ quality }),
      ]);
    expect([await save({ a: 1 }), await save({ a: 2 })].map(({ exit }) => exit)).toEqual([EXIT_OK, EXIT_OK]);
    expect(new Set(api.starts.map(({ key }) => key)).size).toBe(2);
  });

  it.each([
    [" https://a.test/b ", 2],
    ["http://a.test/b", 2],
    ["see https://a.test/b", 1],
    ["https://a.test/b is good", 1],
    ["hello", 1],
  ])("the text %j is paid %i times in two runs", async (text, times) => {
    const line = ["run", "make-speech", "--option", `text=${text}`, "--out", "a.mp3", "--overwrite"];
    for (let run = 1; run <= 2; run++) expect(await cli(line)).toMatchObject({ exit: EXIT_OK, out: "a.mp3\n" });
    expect(api.paid).toBe(times);
  });

  it("one link beside an id is enough to read both anew", async () => {
    const line = "run add-subtitles file_1 --file subtitles=https://a.test/b.srt --out x.mp4 --overwrite";
    expect(await cli(line)).toEqual({ exit: EXIT_OK, out: "x.mp4\n", err: "" });
    await cli(line);
    expect(api.paid).toBe(2);
  });

  it("asks for an earlier job only where one can have been", async () => {
    await put("a.docx");
    await cli("convert a.docx --to pdf --out b.pdf");
    expect(asked()).toHaveLength(0);
    const again = await cli("convert a.docx --to pdf --out b.pdf");
    expect(again).toMatchObject({ exit: EXIT_OK, out: "b.pdf\n" });
    expect(again.err).toMatch(/\b1 .*--again --overwrite/);
    expect(asked().map(({ pathname }) => pathname)).toEqual(["/v1/jobs"]);
    await cli("convert a.docx --to pdf --out b.pdf --overwrite --option reference=mine");
    // It makes no file, so the one that is here is of something else.
    await cli("run file-info a.docx --out b.pdf");
    expect(asked()).toHaveLength(1);
  });

  it("a key that may not read the jobs still converts, and another refusal is told", async () => {
    await put("a.docx", "a.pdf");
    const refuses = (status: number) =>
      answers((body, { method, url }) =>
        method === "GET" && new URL(url).pathname === "/v1/jobs" ? refuse(status) : body,
      );
    refuses(403);
    expect((await cli("convert a.docx --to pdf --overwrite")).exit).toBe(EXIT_OK);
    vi.restoreAllMocks();
    refuses(400);
    expect((await cli("convert a.docx --to pdf --overwrite")).exit).toBe(EXIT_FAILED);
    expect(api.starts).toHaveLength(1);
  });

  it("a pattern leaves out what an earlier run made, also with a long number", async () => {
    await put("a.jpg", "a-compress-image-12.jpg");
    const { err } = await cli("run compress-image *.jpg");
    expect(api.starts.map(({ files }) => files[0]?.[1])).toEqual(["a.jpg"]);
    expect(err).toContain("1 file left out");
  });

  it("only a name that is known before can be taken before", async () => {
    await put("x.pdf", "a.docx", "a.pdf");
    expect((await cli("convert https://a.test/b.docx --to pdf")).out).toBe("b.pdf\n");
    // Nothing is saved, so nothing is in the way.
    expect(await cli("convert a.docx --to pdf --no-wait")).toMatchObject({ exit: EXIT_OK, out: "job_2\n" });
    expect((await cli("convert a.docx --to pdf --no-wait --out b.pdf")).err).toContain("--no-wait");
  });
});

describe("what is told", () => {
  it("about an error, only what is ours", () => {
    const nothing = { code: null, param: null, request_id: null };
    expect(told(Object.assign(new Error("a"), { code: "ENOSPC" }))).toEqual({ message: "a", ...nothing });
    expect(told(Object.assign(new NovitoraError("a"), { code: 5, param: "to" }))).toEqual({
      message: "a",
      ...nothing,
      param: "to",
    });
    expect(told("a")).toEqual({ message: "a", ...nothing });
  });

  it.each([
    "unknown_option",
    "invalid_option",
    "missing_option",
    "no_longer_offered",
    "temporarily_unavailable",
    "ENOSPC",
    "EDQUOT",
    "EROFS",
    "insufficient_credits",
    "spending_cap_reached",
    "upload_limit_reached",
  ])("%s holds for every file, so the others are not sent", async (code) => {
    await put("a.docx", "b.docx");
    api.onStart = () => {
      throw Object.assign(new NovitoraError("no"), { code });
    };
    const { exit, out } = await cli("convert a.docx b.docx --to pdf --concurrency 1 --json");
    expect(api.starts).toHaveLength(1);
    expect(exit).toBe(/credits|cap|limit/.test(code) ? EXIT_REFUSED : EXIT_FAILED);
    const [first, second] = JSON.parse(out);
    expect(first).toMatchObject({ status: "not_started", job_id: null, outputs: [], warnings: [], error: { code } });
    expect(second).toMatchObject({
      status: "not_started",
      error: {
        message: expect.stringContaining("another file"),
        code: null,
        param: null,
        request_id: null,
      },
    });
  });

  it("which files a failure is about", async () => {
    await put("a.pdf", "b.pdf", "c.pdf");
    api.onStart = () => ({ status: 400, code: "x" });
    const err = async (line: string) => (await cli(line)).err;
    expect(await err("run merge-pdf a.pdf b.pdf --out all.pdf")).toBe(
      "novitora: a.pdf, b.pdf: about x (request req_1)\n",
    );
    expect(await err("run merge-pdf a.pdf b.pdf c.pdf --out all.pdf")).toBe(
      "novitora: 3 files: about x (request req_1)\n",
    );
    expect(await err("run split-pdf a.pdf")).toBe("novitora: a.pdf: about x (request req_1)\n");
    expect(await err("run make-speech --option text=x")).toBe("novitora: about x (request req_1)\n");
  });

  it("how many were started, and their jobs", async () => {
    await put("a.docx", "b.docx");
    api.onStart = ({ files }) => (files[0]?.[1] === "b.docx" ? { status: 400, code: "x" } : undefined);
    const { exit, out, err } = await cli("convert a.docx b.docx --to pdf --no-wait");
    expect({ exit, out }).toEqual({ exit: EXIT_FAILED, out: "job_1\n" });
    expect(err).toContain("novitora: 1 of 2 files started, 1 failed.\n");
    api.onStart = () => undefined;
    const all = JSON.parse((await cli("convert a.docx b.docx --to pdf --no-wait --json")).out);
    expect(all.map((one: { job_id: string }) => one.job_id)).toEqual(["job_1", "job_2"]);
  });

  it("the warnings of a job", async () => {
    await put("a.docx");
    answers((body) =>
      Array.isArray(body.warnings) ? { ...body, warnings: [{ code: "w", message: "Look at it." }] } : body,
    );
    expect((await cli("convert a.docx --to pdf")).err).toBe("novitora: a.docx: Look at it.\n");
  });

  it("how to go on after a job that somebody canceled", async () => {
    await put("a.docx");
    answers((body) =>
      Array.isArray(body.warnings)
        ? { ...body, status: "canceled", outputs: [], error: { code: "job_canceled", message: "It was canceled." } }
        : body,
    );
    const { exit, err } = await cli("convert a.docx --to pdf");
    expect(exit).toBe(EXIT_FAILED);
    expect(err).toContain("To run it anew, pass --again.");
    expect(err).not.toContain("jobs wait");
  });

  it("where to look for the job of a link after Ctrl-C", async () => {
    const stop = async (line: string) => {
      const controller = new AbortController();
      api.onStart = () => {
        controller.abort();
        return undefined;
      };
      return cli(line, controller.signal);
    };
    const link = "https://a.test/b.docx";
    const one = await stop(`convert ${link} --to pdf`);
    expect(one.exit).toBe(EXIT_STOPPED);
    expect(one.err).toMatch(/novitora jobs list --reference cli-[0-9a-f]{64}\n/);
    expect((await stop(`convert ${link} --to pdf --option reference=mine`)).err).toContain("novitora jobs list\n");
    await put("a.docx");
    expect((await stop(`convert a.docx ${link} --to pdf`)).err).toContain(
      "but it reads links anew, and that costs again",
    );
    expect((await stop("convert a.docx --to pdf")).err).toContain("and nothing is paid twice");
  });
});

describe("the list at the end of a ZIP", () => {
  /** An entry of this size, with a name, more facts and a comment behind it. */
  const entry = (size: number, name = 1, more = 0, comment = 0) => {
    const one = Buffer.alloc(46 + name + more + comment);
    one.write("PK\u0001\u0002", "latin1");
    one.writeUInt32LE(size, 24);
    one.writeUInt16LE(name, 28);
    one.writeUInt16LE(more, 30);
    one.writeUInt16LE(comment, 32);
    return one;
  };
  const sizes = async (before: number, entries: Buffer[], { comment = 0, moved = 0 } = {}) => {
    const list = Buffer.concat(entries);
    const end = Buffer.alloc(22 + comment);
    end.write("PK\u0005\u0006", "latin1");
    end.writeUInt32LE(list.length, 12);
    end.writeUInt32LE(before + moved, 16);
    const path = join(dir, "a.zip");
    await writeFile(path, Buffer.concat([Buffer.alloc(before), list, end]));
    return sizesInZip(path);
  };

  it("gives every size, whatever stands beside it", async () => {
    expect(await sizes(5, [entry(7), entry(8, 3, 9, 5), entry(9, 2, 1), entry(10, 0, 0, 4), entry(11, 0)])).toEqual([
      7, 8, 9, 10, 11,
    ]);
    expect(await sizes(0, [entry(1)], { comment: 65_535 })).toEqual([1]);
    expect(await sizes(200_000, [entry(1), entry(2)], { comment: 3 })).toEqual([1, 2]);
    expect(await sizes(3, [])).toEqual([]);
  });

  it("is empty where there is none, or where it cannot be", async () => {
    expect(await sizes(5, [entry(7)], { moved: 100 })).toEqual([]);
    for (const text of ["", "x", "no ZIP at all, and long enough to hold the end of one"]) {
      await writeFile(join(dir, "b.zip"), text);
      expect(await sizesInZip(join(dir, "b.zip"))).toEqual([]);
    }
  });
});

it("leaves nothing beside the result", async () => {
  await put("a.docx");
  await cli("convert a.docx --to pdf --out new/folder/");
  expect(await readdir(join(dir, "new/folder"))).toEqual(["a.pdf"]);
  expect(await readFile(join(dir, "new/folder/a.pdf"), "utf8")).toBe("job_1 a.pdf");
});

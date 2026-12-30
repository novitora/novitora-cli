// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import type { Download, Novitora } from "@novitora/sdk/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT_FAILED, EXIT_NOT_READY, EXIT_OK, EXIT_REFUSED, EXIT_STOPPED, EXIT_USAGE, run } from "../src/index.js";
import { pathFor, saveJob } from "../src/results.js";
import { VERSION } from "../src/version.js";
import { lineOf } from "../src/webhooks/deliver.js";
import { Api, type Job, type Refusal } from "./api.js";
import { FIRST, holdToSchema, SCHEMA } from "./schema.js";

const KEY = "nvt_live_eu_topsecret";
const isRoot = process.getuid?.() === 0;
const isWindows = process.platform === "win32";
let dir: string;
let api: Api;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "novitora-cli-")));
  api = new Api();
});
afterEach(() => rm(dir, { recursive: true, force: true }));

interface Around {
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  stdin?: string;
  /** What comes through the pipe, piece by piece. */
  piped?: string[];
  isTerminal?: { stdin: boolean; stdout: boolean };
  /** Stands for the reader of the pipe. */
  onBytes?: (count: number) => void | Promise<void>;
}
/** What a run of several files says first. `test/folder.test.ts` looks at it. */
const COST = /^novitora: [\d,]+ (files?|jobs?).* At least .*\n/m;
/** Runs a command line in the test's folder. Paths come back without that folder. */
const cli = async (
  line: string | string[],
  { env, signal, stdin = "", piped = [], isTerminal = { stdin: false, stdout: false }, onBytes }: Around = {},
) => {
  let out = "";
  let err = "";
  let count = 0;
  const args = typeof line === "string" ? line.split(" ") : line;
  const exit = await run(args, {
    client: { fetch: api.fetch as typeof fetch },
    io: {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      stdin: async () => stdin,
      stdinBytes: async function* () {
        for (const text of piped) yield Buffer.from(text);
      },
      stdoutBytes: async (bytes) => {
        await onBytes?.(++count);
        out += Buffer.from(bytes).toString("latin1");
      },
      isTerminal,
    },
    // Never the folder of whoever runs the tests.
    env: {
      NOVITORA_API_KEY: KEY,
      NOVITORA_BASE_URL: "https://api.test",
      XDG_CONFIG_HOME: "/nowhere",
      APPDATA: "/nowhere",
      ...env,
    },
    cwd: dir,
    ...(signal ? { signal } : {}),
  });
  holdToSchema(args, out);
  // In JSON a backslash of Windows is written twice.
  const plain = (text: string) => text.replace(/\\\\?/g, "/").replaceAll(`${dir.replaceAll(sep, "/")}/`, "");
  return { exit, out: plain(out), err: plain(err).replace(COST, "") };
};
/** Makes files whose content is their own name, unless it is given. */
const put = async (names: string[], content?: string) => {
  for (const name of names) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), content ?? `about ${name}`);
  }
};
const read = (name: string) => readFile(join(dir, name), "utf8");
/** Every file in the test's folder, by its path. */
const all = async () => {
  const found = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = found.filter((one) => one.isFile()).map((one) => join(one.parentPath, one.name));
  return files.map((one) => one.slice(dir.length + 1).replaceAll(sep, "/")).sort();
};
const lines = (text: string) => text.split("\n").filter(Boolean).sort();
/** The first file of each start. */
const sent = () => api.starts.map(({ files }) => files[0]?.[1]).sort();

describe("a file and its result", () => {
  it("saves the result next to the file, prints where, and says who asks", async () => {
    await put(["letter.docx"]);
    expect(await cli("convert letter.docx --to pdf")).toEqual({ exit: EXIT_OK, out: "letter.pdf\n", err: "" });
    expect(await read("letter.pdf")).toBe("job_1 letter.pdf");
    const [, start, download] = api.requests;
    expect(start?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(start?.headers.get("user-agent")).toContain(`novitora-cli/${VERSION}`);
    expect(download?.headers.get("authorization")).toBeNull();
  });

  it("says how the calls before ended, unless NOVITORA_TELEMETRY switches it off", async () => {
    await put(["a.docx", "b.docx"]);
    const told = async (telemetry?: string) => {
      const before = api.requests.length;
      const starts = api.starts.length;
      const line = "convert a.docx b.docx --to pdf --again --overwrite -c 1";
      expect((await cli(line, { env: { NOVITORA_TELEMETRY: telemetry } })).exit).toBe(EXIT_OK);
      expect(api.starts.length).toBe(starts + 2);
      return api.requests.slice(before).flatMap(({ url, headers }) => {
        const calls = headers.get("novitora-last-call");
        // No other address hears of it.
        if (url.host !== "api.test") expect(calls).toBeNull();
        return calls?.replace(/ms=\d+/g, "ms=_") ?? [];
      });
    };
    const calls = await told();
    expect(calls.join(", ")).toMatch(/start;end=ok;ms=_.*download;end=ok;ms=_/);
    expect(calls.join(", ")).not.toMatch(/docx|pdf|secret|nvt/);
    for (const off of ["0", "false", " OFF "]) expect(await told(off)).toEqual([]);
  });

  it("never puts a result in the place of its file, unless that is asked for", async () => {
    await put(["IMG.JPG", "photo.png"]);
    const { out } = await cli("run compress-image IMG.JPG photo.png");
    expect(lines(out)).toEqual(["IMG-compress-image.jpg", "photo-compress-image.png"]);
    expect(await read("IMG.JPG")).toBe("about IMG.JPG");
    expect((await cli("run compress-image photo.png --out photo.png")).exit).toBe(EXIT_FAILED);
    expect(await read("photo.png")).toBe("about photo.png");
    expect((await cli("run compress-image photo.png --out photo.png --overwrite")).exit).toBe(EXIT_OK);
    expect(await read("photo.png")).toMatch(/^job_/);
    // Nor in the place of one that goes with it: nobody knows before how the result ends.
    await put(["film.mp4", "film-add-subtitles.srt"]);
    const film = await cli("run add-subtitles film.mp4 --file subtitles=film-add-subtitles.srt --overwrite");
    expect(film.out).toBe("film-add-subtitles-2.mp4\n");
  });

  it("keeps the old ending where two files differ in nothing else", async () => {
    await put(["photo.png", "photo.jpg"]);
    expect(lines((await cli("convert photo.png photo.jpg --to webp")).out)).toEqual([
      "photo.jpg.webp",
      "photo.png.webp",
    ]);
  });

  it("shortens a name that no file system would take", async () => {
    const letters = "ж".repeat(126);
    await put([`${letters}.md`]);
    const { out, err } = await cli(["convert", `${letters}.md`, "--to", "docx"]);
    expect({ out, err }).toEqual({ out: `${letters.slice(0, 120)}.docx\n`, err: "" });
    expect((await cli(["convert", `${letters}.md`, "--to", "docx"])).err).toContain("here already");
  });

  it("takes a name from the API as a name, never as a path", async () => {
    api.nameOf = () => "../../escape.pdf";
    expect((await cli("convert https://example.com/a.docx --to pdf")).out).toBe("escape.pdf\n");
    api.nameOf = () => "..";
    expect((await cli("convert https://example.com/b.docx --to pdf --out in/")).out).toBe("in/result\n");
    const place = {
      tool: "convert",
      folder: dir,
      name: undefined,
      isTaken: () => false,
      each: true,
      overwrite: true,
    };
    expect(["../x.pdf", "/etc/x.pdf", "..", "in/.."].map((name) => pathFor(place, name))).toEqual(
      ["x.pdf", "x.pdf", "result", "result"].map((name) => join(dir, name)),
    );
    // One without an ending finds a place too, also where `a` with any ending is taken.
    let tries = 0;
    const isTaken = (path: string) => {
      if (++tries > 9) throw new Error("It never ends.");
      return path === join(dir, "a") || path.startsWith(join(dir, "a."));
    };
    const name = { input: "a.png", keepsEnding: true, more: "" };
    expect(pathFor({ ...place, name, isTaken }, "a")).toBe(join(dir, "a-convert"));
    // Nor is the name of a tool, and an ending is short, or it is none.
    const isPlain = (path: string) => path === join(dir, "x.pdf");
    for (const tool of ["../../x", "..", "/etc/x", "a\\..\\b", "x".repeat(5000)]) {
      const path = pathFor({ ...place, tool, isTaken: isPlain }, "x.pdf");
      expect(dirname(path)).toBe(dir);
      expect(basename(path)).toMatch(/^x-[\w-]{1,60}\.pdf$/);
    }
    for (const own of [undefined, name]) {
      const path = pathFor({ ...place, name: own }, `a.${"b".repeat(250)}`);
      expect(Buffer.byteLength(basename(path))).toBeLessThanOrEqual(255);
    }
    const long = { ...name, input: `${"a".repeat(250)}.b` };
    const isLong = (given: string, own?: typeof name) =>
      Buffer.byteLength(basename(pathFor({ ...place, name: own }, given))) > 255;
    expect(isLong(`x.${"あ".repeat(14)}`, long)).toBe(false);
    const began = performance.now();
    expect(isLong("a".repeat(500_000))).toBe(false);
    expect(performance.now() - began).toBeLessThan(1000);
    expect(basename(pathFor(place, "invoice_\u202efdp.sh"))).toBe("invoice_ fdp.sh");
  });

  it("does not let one result of a job replace another of the same name", async () => {
    const outputs = ["x/a.pdf", "a.pdf"].map((name, at) => ({ id: `file_${at}`, name, label: null, size: 5 }));
    const job = { id: "job_1", outputs, output_count: 2, download_url: null } as unknown as Parameters<
      typeof saveJob
    >[1];
    const download = async ({ id }: { id: string }) =>
      ({ name: "a.pdf", isZip: false, stream: new Blob([id]).stream() }) as unknown as Download;
    const client = { download } as unknown as Novitora;
    const place = { tool: "convert", folder: dir, name: undefined, isTaken: () => false, each: true, overwrite: true };
    const saved = new Map<string, boolean>();
    for (let time = 0; time < 4; time++) {
      // Also when only the answer with the file itself says the same name.
      if (time === 2) Object.assign(outputs[1] ?? {}, { name: "b.pdf" });
      const work = saveJob(client, job, place, new AbortController().signal, { saved });
      await expect(work).rejects.toThrow("Another result of this run is saved as");
      expect(await readFile(join(dir, "a.pdf"), "utf8")).toBe("file_0");
    }
  });

  it("does not let one result of a run replace another", async () => {
    const links = ["https://example.com/1/a.docx", "https://example.com/2/a.docx"];
    const { exit, out, err } = await cli(["convert", ...links, "--to", "pdf", "--overwrite", "--concurrency", "1"]);
    expect({ exit, out }).toEqual({ exit: EXIT_FAILED, out: "a.pdf\n" });
    expect(err).toContain(
      "2/a.docx: Another result of this run is saved as a.pdf. The job is done and paid. Get the result with: novitora jobs wait",
    );
    expect(await read("a.pdf")).toBe("job_1 a.pdf");
    // What the API calls `b.pdf` keeps clear of the name that is meant for a file of this machine.
    await put(["b.md"]);
    const mixed = await cli(["convert", "https://example.com/b.docx", "b.md", "--to", "pdf"]);
    expect(lines(mixed.out)).toEqual(["b-convert.pdf", "b.pdf"]);
    expect(await read("b.pdf")).toContain("b.pdf");
  });

  it("saves several results as one ZIP, but not under a name that says something else", async () => {
    await put(["3-pages.pdf"]);
    const wrong = await cli("convert 3-pages.pdf --to png --out cover.png");
    expect(wrong).toMatchObject({ exit: EXIT_FAILED, out: "" });
    expect(wrong.err).toContain("several files");
    expect(await readdir(dir)).toEqual(["3-pages.pdf"]);
    expect((await cli("convert 3-pages.pdf --to png --out cover.zip")).out).toBe("cover.zip\n");
    expect((await cli("convert 3-pages.pdf --to png")).out).toBe("3-pages.zip\n");
    expect(api.paid).toBe(1);
  });

  it("saves every file with --each, also more than a hundred and what stands beside the result", async () => {
    await put(["120-pages.pdf", "scan.pdf"]);
    const { out } = await cli("run split-pdf 120-pages.pdf --each --out pages/");
    expect(lines(out)).toHaveLength(120);
    expect(await readdir(join(dir, "pages"))).toHaveLength(120);
    expect((await cli("run ocr-pdf scan.pdf --out text.pdf")).out).toBe("text.pdf\n");
    expect(lines((await cli("run ocr-pdf scan.pdf --each --out text/")).out)).toEqual([
      "text/scan.pdf",
      "text/scan.txt",
    ]);
  });

  it("replaces nothing by itself, and finds that out before anything is sent", async () => {
    await put(["letter.docx", "letter.pdf"]);
    const { exit, err } = await cli("convert letter.docx --to pdf");
    expect({ exit, starts: api.starts.length }).toEqual({ exit: EXIT_FAILED, starts: 0 });
    expect(err).toContain("letter.pdf exists. Pass --overwrite");
    expect((await cli("convert letter.docx --to pdf --overwrite")).exit).toBe(EXIT_OK);
    expect(await read("letter.pdf")).toBe("job_1 letter.pdf");
  });

  it("names a place that is taken once, and says when its result is paid already", async () => {
    await put(["photo.jpg", "out/photo.jpg"]);
    expect((await cli("run compress-image photo.jpg --out photo.jpg")).err).toBe(
      "novitora: photo.jpg exists. Pass --overwrite to replace it, or --out to save elsewhere.\n",
    );
    // Without a format only the job tells how its result ends.
    expect((await cli("run compress-image photo.jpg --out out/")).err).toBe(
      "novitora: photo.jpg: out/photo.jpg exists. Pass --overwrite to replace it, or --out to save elsewhere. The job is done and paid. Get the result with: novitora jobs wait job_1 --out <path>\n",
    );
    expect((await cli("run compress-image photo.jpg --out out/ --overwrite")).out).toBe("out/photo.jpg\n");
    expect(api.paid).toBe(1);
  });

  it("puts nothing in the place of a folder or a device", async () => {
    await put(["letter.docx", "letter.pdf/x"]);
    expect((await cli("convert letter.docx --to pdf --overwrite")).err).toContain("letter.pdf is a folder");
    if (isWindows) return;
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(join(dir, "socket.pdf"), resolve));
    const device = await cli("convert letter.docx --to pdf --out socket.pdf --overwrite");
    server.close();
    expect(device.err).toContain("socket.pdf is not a file");
    expect(api.starts).toHaveLength(0);
  });
});

describe("folders and patterns", () => {
  it("takes what fits from a folder, and its subfolders with their names", async () => {
    await put(["in/a.docx", "in/b.MD", "in/sub/c.docx", "in/notes.db", "in/.hidden.docx", "in/Out/old.docx"]);
    await put(["in/outside/d.docx"]);
    const { exit, out, err } = await cli("convert in --to pdf --out in/out");
    expect(lines(out)).toEqual(["in/out/a.pdf", "in/out/b.pdf", "in/out/outside/d.pdf", "in/out/sub/c.pdf"]);
    expect({ exit, err }).toEqual({ exit: EXIT_OK, err: "novitora: 1 file in in left out (.db).\n" });
    expect((await cli("convert in/sub --to txt --out .")).out).toBe("c.txt\n");
  });

  it.skipIf(isWindows)("follows a symbolic link only when somebody names it", async () => {
    await put(["in/a.docx", "private/b.docx", "private/c.docx"]);
    await symlink("../private/b.docx", join(dir, "in/b.docx"));
    await symlink("../private", join(dir, "in/more"));
    await cli("convert in --to pdf --out out");
    await cli(["convert", "in/**/*.docx", "--to", "txt", "--out", "out"]);
    expect(sent()).toEqual(["a.docx", "a.docx"]);
    await cli(["convert", "in/b.docx", "in/more/c*.docx", "--to", "pdf", "--out", "out"]);
    expect(sent()).toEqual(["a.docx", "a.docx", "b.docx", "c.docx"]);
  });

  it("leaves the packages of a project out, unless somebody names their folder", async () => {
    await put(["mine.md", "node_modules/a/one.md", "node_modules/a/two.docx", "sub/node_modules/b/three.md"]);
    for (const [text, ...found] of [
      [".", "out/mine.pdf"],
      ["**/*.md", "out/mine.pdf"],
      ["node_modules", "out/a/one.pdf", "out/a/two.pdf"],
      ["node_modules/*/*.md", "out/a/one.pdf"],
      ["**/node_modules/b/*.md", "out/sub/node_modules/b/three.pdf"],
    ] as [string, ...string[]][])
      expect(lines((await cli(["convert", text, "--to", "pdf", "--out", "out"])).out)).toEqual(found);
  });

  it("keeps the subfolders that a pattern finds", async () => {
    await put(["in/a/x.docx", "in/b/x.docx", "in/x.docx"]);
    const { out } = await cli(["convert", "in/**/*.docx", "--to", "pdf", "--out", "out"]);
    expect(lines(out)).toEqual(["out/a/x.pdf", "out/b/x.pdf", "out/x.pdf"]);
  });

  it("knows a format by its second name too", async () => {
    await put(["photos/one.jpeg", "photos/two.png", "photos/readme.md"]);
    expect(lines((await cli("run compress-image photos --out small")).out)).toEqual(["small/one.jpg", "small/two.png"]);
    await cli("convert photos --to jpeg --out jpg");
    expect(api.starts.at(-1)?.options.to).toBe("jpg");
  });

  it("takes files without an ending only when it hears what they are", async () => {
    await put(["in/a.heic", "in/scan"]);
    expect((await cli("convert in --to jpg --out out")).err).toContain("1 file in in left out (no ending)");
    expect(lines((await cli("convert in --from HEIC --to jpg --out new")).out)).toEqual(["new/a.jpg", "new/scan.jpg"]);
  });

  it("joins files in the order of their numbers, without the result of the last time", async () => {
    await put(["page-10.pdf", "page-2.pdf", "page-1.pdf"]);
    for (const text of ["first", "changed"]) {
      await put(["page-1.pdf"], text);
      expect((await cli(["run", "merge-pdf", "page-*.pdf", "--out", "page-all.pdf", "--overwrite"])).exit).toBe(0);
      expect(api.starts.at(-1)?.files.map(([, name]) => name)).toEqual(["page-1.pdf", "page-2.pdf", "page-10.pdf"]);
    }
  });

  it("reads brackets and parentheses in names as they are", async () => {
    await put(["Reports (final)/IMG (1).png", "Reports (final)/IMG (2).png", "Reports (final)/IMG 3.png"]);
    await put(["a[1].png", "!new/b.png"]);
    await cli(["convert", "Reports (final)/IMG (*).png", "a[1].png", "!new/*.png", "--to", "webp", "--out", "out"]);
    expect(sent()).toEqual(["IMG (1).png", "IMG (2).png", "a[1].png", "b.png"]);
    await cli(["convert", "Reports (final)/@(IMG 3|x).png", "--to", "webp", "--out", "out"]);
    expect(sent()).toContain("IMG 3.png");
  });

  it("takes the patterns of Windows there", async () => {
    await put(["docs/a.docx", "docs/sub (1)/b.docx"]);
    const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      await cli(["convert", "docs\\**\\*.docx", "--to", "pdf", "--out", "out"]);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
    expect(sent()).toEqual(["a.docx", "b.docx"]);
  });

  it("takes a file once, however often it is named", async () => {
    await put(["a.docx"]);
    expect((await cli(["convert", "a.docx", "./a.docx", "*.docx", "--to", "pdf"])).out).toBe("a.pdf\n");
    expect(api.starts).toHaveLength(1);
  });

  it("refuses files whose results would have one name", async () => {
    await put(["a/x.docx", "b/x.docx", "a/x.heic", "b/x.jpg"]);
    const { exit, err } = await cli("convert a/x.docx b/x.docx --to pdf --out all/");
    expect(exit).toBe(EXIT_USAGE);
    expect(err).toContain("The results of a/x.docx and b/x.docx would have the same names");
    expect((await cli("convert a/x.heic b/x.jpg --to png --each --out all/")).exit).toBe(EXIT_USAGE);
    expect(api.starts).toHaveLength(0);
  });

  it.each([
    ["convert --to webp --out o", ["a.heic", "a.png"], ["o/a.heic.webp", "o/a.png.webp"]],
    [
      "convert --to webp --out o",
      ["a.heic", "a.png", "a.png.jpg"],
      ["o/a.heic.webp", "o/a.png-convert.webp", "o/a.png.webp"],
    ],
    [
      "convert --to jpg --out o",
      ["a.heic", "a.png", "a.png.jpg"],
      ["o/a.heic.jpg", "o/a.png-convert.jpg", "o/a.png.jpg"],
    ],
    // Nobody knows before how these results end.
    [
      "run compress-image --out o",
      ["a.jpeg", "a.jpg", "a.jpeg.jpg"],
      ["o/a.jpeg-compress-image.jpg", "o/a.jpeg.jpg", "o/a.jpg"],
    ],
    [
      "run compress-image --out o",
      ["a.jpg", "a.png", "a.png.jpg"],
      ["o/a.jpg", "o/a.png", "o/a.png-compress-image.jpg"],
    ],
    // Several pictures come as a ZIP, so there both names keep the old ending.
    [
      "convert --to webp --out o",
      ["2-pages.png", "2-pages.webp", "2-pages.webp.heic"],
      ["o/2-pages.png.zip", "o/2-pages.webp-convert.zip", "o/2-pages.webp.zip"],
    ],
    // The results of files elsewhere come between the files that are read.
    [
      "run compress-image --out .",
      ["a.jpg", "in/a-compress-image.jpg"],
      ["a-compress-image-compress-image.jpg", "a-compress-image.jpg"],
    ],
    ["convert --to webp --out .", ["a.webp", "in/a-convert.png"], ["a-convert-convert.webp", "a-convert.webp"]],
    [
      "convert --to webp --out o --overwrite",
      ["a.jpg", "a.png", "a.png.jpg", "o/a.png-convert.webp"],
      ["o/a.jpg.webp", "o/a.png-convert-2.webp", "o/a.png-convert-convert.webp", "o/a.png.webp"],
    ],
    [
      "run split-pdf --each --out o",
      ["2-pages.pdf", "2-pages-1.pdf"],
      ["o/2-pages-1-1.pdf", "o/2-pages-1-2.pdf", "o/2-pages-1-split-pdf.pdf", "o/2-pages-2.pdf"],
    ],
  ])("gives every result of a run a name of its own, whatever the order: %s %j", async (line, files, made) => {
    await put(files);
    for (const names of [files, files.toReversed()]) {
      const { exit, out } = await cli(`${line} ${names.join(" ")}`);
      expect({ exit, out: lines(out), paid: api.paid }).toEqual({ exit: EXIT_OK, out: made, paid: files.length });
    }
    for (const one of files) expect(await read(one)).toBe(`about ${one}`);
  });

  it.each([
    ["run merge-pdf a.pdf a-merge-pdf.pdf --out o", ["a.pdf", "a-merge-pdf.pdf"]],
    ["run merge-pdf a.pdf a-merge-pdf.pdf --out all.pdf", ["a.pdf", "a-merge-pdf.pdf"]],
    ["convert in --to pdf --out o", ["in/a.png", "in/a-convert.png"]],
    ["convert * --to jpg", ["a.png", "a-convert.png"]],
  ])("leaves out nothing that this command would not make: %s of %j", async (line, files) => {
    await put(files);
    const { exit, err } = await cli(line);
    expect({ exit, err }).toEqual({ exit: EXIT_OK, err: "" });
    expect(api.starts.flatMap((start) => start.files.map(([, name]) => name)).sort()).toEqual(
      files.map((one) => one.replace("in/", "")).sort(),
    );
  });

  it("works on eight files at the same time, or on as many as you say", async () => {
    await put(Array.from({ length: 20 }, (_, at) => `in/${at}.docx`));
    await cli("convert in --to pdf --out out");
    expect(api.most).toBeGreaterThan(1);
    expect(api.most).toBeLessThanOrEqual(8);
    api.most = 0;
    await cli("convert in --to txt --out out --concurrency 1");
    expect(api.most).toBe(1);
  });
});

describe("the same command again", () => {
  it.each(["convert in --to pdf --out out", "run split-pdf in --each --out out"])(
    "sends nothing and pays nothing when the results are here: %s",
    async (line) => {
      await put(
        ["in/2-pages.pdf", "in/b.pdf"].map((one) => (line.includes("--to pdf") ? one.replace("pdf", "docx") : one)),
      );
      const first = await cli(line);
      // The clock of this machine can be wrong.
      for (const one of await readdir(join(dir, "out"))) await utimes(join(dir, "out", one), 0, 0);
      const second = await cli(line);
      expect(lines(second.out)).toEqual(lines(first.out));
      expect(second).toMatchObject({ exit: EXIT_OK, err: expect.stringContaining("2 results were here already") });
      expect(api.starts).toHaveLength(2);
    },
  );

  it("goes on after it was stopped, and nothing is paid twice", async () => {
    await put(Array.from({ length: 10 }, (_, at) => `in/${at}.docx`));
    const stop = new AbortController();
    api.onStart = () => {
      if (api.starts.length === 4) stop.abort();
      return undefined;
    };
    const first = await cli("convert in --to pdf --out out --concurrency 2", { signal: stop.signal });
    expect(first.exit).toBe(EXIT_STOPPED);
    expect(first.err).toMatch(/^novitora: stopped, \d of 10 files done\. .* nothing is paid twice\.\n$/);
    expect((await cli("convert in --to pdf --out out")).exit).toBe(EXIT_OK);
    expect(await readdir(join(dir, "out"))).toHaveLength(10);
    expect(api.paid).toBe(10);
  });

  it("does not promise that after a stop with --again, and names the job that goes on", async () => {
    await put(["in/a.docx", "in/slow.docx"]);
    const stop = new AbortController();
    const run = cli("convert in --to pdf --out out --again --concurrency 1", { signal: stop.signal });
    const isWaiting = () => api.requests.some(({ url }) => url.pathname === "/v1/jobs/job_2");
    await vi.waitFor(() => expect(isWaiting()).toBe(true), 5000);
    stop.abort();
    expect((await run).err).toBe(
      "novitora: in/slow.docx: goes on as job_2. Get it with: novitora jobs wait job_2\nnovitora: stopped, 1 of 2 files done. With --again the same command begins anew, and costs again.\n",
    );
  });

  it("says how to find a job when it was stopped before the API could name it", async () => {
    const stop = new AbortController();
    api.onStart = () => void stop.abort();
    const { err } = await cli("convert https://example.com/a.docx --to pdf", { signal: stop.signal });
    const [, advice = ""] = /a\.docx: its job may go on\. Look for it with: novitora (.*)\n/.exec(err) ?? [];
    expect((await cli(advice)).out).toMatch(/^job_1 .*\n$/);
    expect(err).toContain("The same command goes on from here, but it reads links anew, and that costs again.");
  });

  it("says that it was stopped, also before there was anything to do", async () => {
    await put(["a.docx"]);
    const { exit, err } = await cli("convert a.docx --to pdf", { signal: AbortSignal.abort() });
    expect({ exit, err, starts: api.starts.length }).toEqual({ exit: 130, err: "novitora: stopped.\n", starts: 0 });
  });

  it("goes on between two files of one job", async () => {
    await put(["5-pages.pdf"]);
    const stop = new AbortController();
    let downloads = 0;
    api.onDownload = (count) => {
      downloads = count;
      if (count === 3) stop.abort();
    };
    expect((await cli("run split-pdf 5-pages.pdf --each --out pages", { signal: stop.signal })).exit).toBe(130);
    expect(await readdir(join(dir, "pages"))).toHaveLength(2);
    const { exit, out } = await cli("run split-pdf 5-pages.pdf --each --out pages");
    expect({ exit, files: lines(out).length, downloads, paid: api.paid }).toEqual({
      exit: EXIT_OK,
      files: 5,
      downloads: 6,
      paid: 1,
    });
    // Asked to replace them, it fetches all five again.
    await rm(join(dir, "pages/5-pages-1.pdf"));
    await cli("run split-pdf 5-pages.pdf --each --out pages --overwrite");
    expect({ downloads, paid: api.paid }).toEqual({ downloads: 11, paid: 1 });
  });

  it.each([
    ["run compress-image *.jpg", ["a.jpg", "b.jpg"], ["a-compress-image.jpg", "b-compress-image.jpg"]],
    ["run compress-image **/*.jpg --out small", ["in/a.jpg"], ["small/in/a.jpg"]],
    ["run remove-background *", ["a.jpg", "a.png"], ["a-remove-background.png", "a.jpg-remove-background.png"]],
    ["run split-pdf . --each --out .", ["3-pages.pdf"], ["3-pages-1.pdf", "3-pages-2.pdf", "3-pages-3.pdf"]],
    ["run ocr-pdf *.pdf --each --out .", ["scan.pdf"], ["scan-ocr-pdf.pdf", "scan.txt"]],
    ["run split-pdf *.pdf --each", ["3-pages.pdf"], ["3-pages-1.pdf", "3-pages-2.pdf", "3-pages-3.pdf"]],
    [
      "run split-pdf *.pdf --each --out out --concurrency 1",
      ["2-pages-1.pdf", "2-pages.pdf"],
      ["out/2-pages-1-1.pdf", "out/2-pages-1-2.pdf", "out/2-pages-1-split-pdf.pdf", "out/2-pages-2.pdf"],
    ],
    ["run compress-image *.jpg -O file_name=small", ["a.jpg"], ["small.jpg"]],
    ["convert * --to webp", ["a.jpg", "b.png"], ["a.webp", "b.webp"]],
    ["convert * --to webp", ["a.jpg", "a.png"], ["a.jpg.webp", "a.png.webp"]],
    ["convert * --to webp", ["a.png", "a.webp"], ["a-convert.webp", "a.png.webp"]],
    [
      "convert * --to webp",
      ["a.jpg", "a.png", "a.png.webp"],
      ["a.jpg.webp", "a.png-convert-2.webp", "a.png-convert.webp"],
    ],
    ["convert . --to webp --each --out .", ["a.jpg", "b.png"], ["a.webp", "b.webp"]],
    ["convert *.pdf --to png", ["2-pages.pdf"], ["2-pages.zip"]],
    ["run merge-pdf *.pdf --out .", ["a.pdf", "b.pdf"], ["a-merge-pdf.pdf"]],
    ["convert *.* --together --to pdf --out out", ["a.jpg", "a.png"], ["out/a.pdf"]],
    ["run make-speech -O text=Ready.", [], ["speech.mp3"]],
  ])(
    "ends with the same files at the same price, run again or stopped anywhere: %s of %j",
    async (line, files, made) => {
      const paid = /merge|together|speech/.test(line) ? 1 : files.length;
      for (let stopAt = 0, isStopped = true; isStopped; stopAt++) {
        await rm(dir, { recursive: true });
        await mkdir(dir);
        await put(files);
        // `a.webp` has the size that a result of this name would have, but it is older.
        for (const one of files) await utimes(join(dir, one), 0, 0);
        api = new Api();
        const stop = new AbortController();
        let steps = 0;
        const step = () => (++steps === stopAt ? stop.abort() : undefined);
        Object.assign(api, { onStart: step, onDownload: step });
        isStopped = (await cli(line, { signal: stop.signal })).exit === EXIT_STOPPED || stopAt === 0;
        const again = async (more: string) => {
          const { exit } = await cli(line + more);
          expect({ stopAt, more, exit, paid: api.paid, there: await all() }).toEqual({
            stopAt,
            more,
            exit: EXIT_OK,
            paid,
            there: [...files, ...made].sort(),
          });
        };
        for (const more of ["", "", " --overwrite", " --no-wait"]) await again(more);
        api.forgetFiles();
        for (const more of ["", " --overwrite"]) await again(more);
      }
    },
  );

  it.each([
    ["run compress-image *", ["a.jpg", "b.jpg"], ["a-compress-image.jpg", "b-compress-image.jpg"]],
    ["run remove-background *", ["a.jpg", "a.png"], ["a-remove-background.png", "a.jpg-remove-background.png"]],
    ["run remove-background *", ["a.png", "a.jpg"], ["a-remove-background.png", "a.jpg-remove-background.png"]],
    [
      "convert * --to webp",
      ["a.png", "a.jpg", "a.png.webp"],
      ["a.jpg.webp", "a.png-convert-2.webp", "a.png-convert.webp"],
    ],
  ])("does not make anything of its own results when a file has changed: %s of %j", async (line, files, made) => {
    await put(files);
    await cli(line);
    await put(files.slice(-1), "changed");
    const { exit, err } = await cli(`${line} --overwrite`);
    expect({ exit, err, paid: api.paid, there: await all() }).toEqual({
      exit: EXIT_OK,
      err: `novitora: ${made.length} files left out: an earlier run made them.\n`,
      paid: files.length + 1,
      there: [...files, ...made].sort(),
    });
  });

  it.each([
    ["convert --to webp", ["a.jpg"], ["a.jpg", "a.heic"], "a.webp"],
    ["run remove-background", ["a.jpg"], ["a.jpg", "a.heic"], "a-remove-background.png"],
    ["convert --to webp", ["a.png", "a.jpg"], ["a.png"], "a.png.webp"],
    // `a.webp` has the size of the result, but it is older. The result of `a.png` is as new, but it is that of `a.png`.
    ["convert --to webp", ["a.png", "a.webp"], ["a.png"], "a.png.webp"],
    ["run remove-background", ["a.jpg", "a.png"], ["a.jpg"], "a.jpg-remove-background.png"],
    ["run remove-background", ["a.jpg.webp", "a.jpg", "a.png"], ["a.jpg.webp"], "a.jpg-remove-background-2.png"],
  ])("knows a result by the name that it got among other files: %s, %j, then %j", async (line, before, after, made) => {
    const files = [...new Set([...before, ...after])].sort();
    await put(files);
    for (const one of files) await utimes(join(dir, one), 0, 0);
    await cli([...line.split(" "), ...before]);
    api.forgetFiles();
    const { exit, out } = await cli([...line.split(" "), ...after]);
    expect({ exit, first: out.split("\n")[0], sent: sent() }).toEqual({ exit: EXIT_OK, first: made, sent: files });
  });

  it.each([
    ["run remove-background", "a.jpg", "a.png", ["a-remove-background.png", "a-remove-background-2.png"]],
    ["convert --to webp --out out", "a.jpg", "a.webp", ["out/a.webp", "out/a-convert.webp"]],
  ])(
    "keeps clear of a result that stays, and tells the two apart later: %s %s, then %s",
    async (line, old, one, made) => {
      await put([old, one]);
      for (const file of [old, one]) await utimes(join(dir, file), 0, 0);
      await cli([...line.split(" "), old]);
      for (const time of ["when it comes", "later"]) {
        const { exit, out } = await cli([...line.split(" "), old, one]);
        expect({ time, exit, out: out.trim().split("\n"), sent: sent() }).toEqual({
          time,
          exit: EXIT_OK,
          out: made,
          sent: [old, one],
        });
      }
      expect((await Promise.all(made.map(read))).map((text) => text.slice(0, 5))).toEqual(["job_1", "job_2"]);
    },
  );

  it("fetches a result that is gone, also when that of the file beside it looks the same", async () => {
    await put(["a.jpg", "a.png"]);
    for (const one of await all()) await utimes(join(dir, one), 0, 0);
    await cli("run remove-background a.jpg a.png");
    await rm(join(dir, "a.jpg-remove-background.png"));
    await cli("run remove-background a.jpg a.png");
    expect({ there: await all(), paid: api.paid }).toEqual({
      there: ["a-remove-background.png", "a.jpg", "a.jpg-remove-background.png", "a.png"],
      paid: 2,
    });
  });

  it("takes no file of yours for a result, also when it has the size and the name of one", async () => {
    await put(["a.png", "a.webp"]);
    await cli("convert * --to webp");
    await rm(join(dir, "a-convert.webp"));
    expect((await cli("convert * --to webp")).exit).toBe(EXIT_OK);
    expect({ paid: api.paid, there: await all() }).toEqual({
      paid: 2,
      there: ["a-convert.webp", "a.png", "a.png.webp", "a.webp"],
    });
    await put(["3-pages.pdf"]);
    await cli("run split-pdf 3-pages.pdf --each --out parts");
    await put(["3-pages-1.pdf"], "x".repeat((await read("parts/3-pages-1.pdf")).length));
    await utimes(join(dir, "3-pages-1.pdf"), 0, 0);
    await cli("run split-pdf *.pdf --each --out .");
    expect(sent()).toContain("3-pages-1.pdf");
    await cli("convert 3-pages.pdf --to png");
    await utimes(join(dir, "3-pages.zip"), 0, 0);
    await put(["3-pages.docx"]);
    await cli("convert 3-pages.pdf 3-pages.docx --to png");
    expect(await all()).toContain("3-pages.pdf.zip");
  });

  it("knows its results also when the API gives them names of their own", async () => {
    await put(["3-pages.pdf"]);
    api.nameOf = (name) => `part of ${name}`;
    await cli("run split-pdf 3-pages.pdf --each --out parts");
    api.forgetFiles();
    const { exit, err } = await cli("run split-pdf 3-pages.pdf --each --out parts");
    expect({ exit, err, paid: api.paid }).toEqual({
      exit: EXIT_OK,
      err: expect.stringContaining("here already"),
      paid: 1,
    });
  });

  it("tells files apart by name and content, not by folder", async () => {
    await put(["in/one.docx", "in/two.docx", "in/copy/one.docx"], "the same");
    const { out } = await cli("convert in --to pdf --out out");
    expect(lines(out)).toEqual(["out/copy/one.pdf", "out/one.pdf", "out/two.pdf"]);
    expect(api.paid).toBe(2);
  });

  it("does not take an old result for that of a changed file or option", async () => {
    await put(["letter.docx"]);
    await cli("convert letter.docx --to pdf");
    await put(["letter.pdf"], "edited by hand");
    expect((await cli("convert letter.docx --to pdf")).err).toContain("exists");
    expect((await cli("convert letter.docx --to pdf --option dpi=300")).err).toContain("exists");
    await put(["letter.docx"], "changed");
    expect((await cli("convert letter.docx --to pdf")).err).toContain("exists");
    expect(api.starts).toHaveLength(1);
    expect((await cli("convert letter.docx --to pdf --overwrite")).exit).toBe(EXIT_OK);
    expect(await read("letter.pdf")).toBe("job_2 letter.pdf");
  });

  it("reads a link anew, but not when its result is here, and never shows its secrets", async () => {
    const link = "https://user:hidden@example.com/in/letter.docx?sign=hidden";
    await cli(["convert", link, "--to", "pdf"]);
    expect((await cli(["convert", link, "--to", "pdf"])).err).toContain("here already");
    await rm(join(dir, "letter.pdf"));
    await cli(["convert", link, "--to", "pdf"]);
    expect(api.starts.map(({ files }) => files)).toEqual([[["file", link]], [["file", link]]]);
    expect(api.starts[0]?.key).not.toBe(api.starts[1]?.key);
    // Whoever lets it replace the result gets what is there now, also a day later.
    await cli(["convert", link, "--to", "pdf", "--overwrite"]);
    api.forgetFiles();
    await cli(["convert", link, "--to", "pdf", "--overwrite"]);
    expect({ paid: api.paid, text: await read("letter.pdf") }).toEqual({ paid: 4, text: "job_4 letter.pdf" });
    api.onStart = () => ({ status: 422, code: "file_unreachable" });
    const { out, err } = await cli(["convert", link, "--to", "txt", "--json"]);
    expect(err).toContain("https://example.com/in/letter.docx: about file_unreachable");
    expect(out + err + JSON.stringify(api.starts.map(({ options }) => options))).not.toContain("hidden");
  });

  it("does not take a ZIP of other options for the result", async () => {
    await put(["12-pages.pdf"]);
    const split = (every: number, more = "") => cli(`run split-pdf 12-pages.pdf -O every=${every}${more}`);
    await split(6);
    expect((await split(6)).err).toContain("here already");
    await split(3, " --overwrite");
    const zip = "12-pages-split-pdf.zip";
    expect(await split(6)).toMatchObject({ exit: EXIT_FAILED, err: expect.stringContaining(`${zip} exists`) });
    await split(6, " --overwrite");
    expect((await split(6)).err).toContain("here already");
    await put([zip], "no ZIP at all");
    expect((await split(6)).exit).toBe(EXIT_FAILED);
    expect(api.paid).toBe(2);
    // The text beside the pages is in no ZIP.
    await cli("run read-pages 12-pages.pdf --out read.zip");
    expect((await cli("run read-pages 12-pages.pdf --out read.zip")).err).toContain("here already");
  });

  it("makes only what has changed with --overwrite, for as long as there are records", async () => {
    await put(["in/a.docx", "in/b.docx", "in/c.docx"]);
    const sync = (more = "") => cli(`convert in --to pdf --out out --overwrite${more}`);
    await sync();
    // While the job has its files, they are fetched once more. That is free, and right in any case.
    await put(["out/a.pdf"], "x".repeat("job_1 a.pdf".length));
    await sync();
    expect({ paid: api.paid, text: (await read("out/a.pdf")).slice(0, 4) }).toEqual({ paid: 3, text: "job_" });
    api.forgetFiles();
    await put(["in/b.docx"], "changed");
    const { exit, err } = await sync();
    expect({ exit, paid: api.paid, b: await read("out/b.pdf") }).toEqual({ exit: 0, paid: 4, b: "job_4 b.pdf" });
    expect(err).toContain("2 results were here already, so nothing was sent for them.");
    await sync(" --again");
    expect(api.paid).toBe(7);
  });

  it("tells again what the tool found out", async () => {
    await put(["scan.pdf"]);
    const first = JSON.parse((await cli("run ocr-pdf scan.pdf --out text.pdf --json")).out);
    expect(first[0].data).toEqual({ page_count: 1 });
    expect(JSON.parse((await cli("run ocr-pdf scan.pdf --out text.pdf --json")).out)).toEqual(first);
  });

  it("does the work once more with --again, and says so when that is the only way", async () => {
    await put(["letter.docx"]);
    await cli("convert letter.docx --to pdf");
    await cli("convert letter.docx --to pdf --again --overwrite");
    expect(api.paid).toBe(2);
    await cli("convert letter.docx --to pdf --again --no-wait");
    await cli("jobs cancel job_3");
    expect((await cli("convert letter.docx --to pdf")).err).toContain("here already");
    await rm(join(dir, "letter.pdf"));
    await cli("jobs delete job_1");
    const { exit, err } = await cli("convert letter.docx --to pdf");
    expect({ exit, err }).toEqual({ exit: EXIT_FAILED, err: expect.stringContaining("pass --again") });
  });

  it.each([
    ["convert a.jpg --to webp", "a.webp"],
    ["run compress-image a.jpg --out out/", "out/a.jpg"],
    ["run split-pdf 2-pages.pdf --each --out out", "out/2-pages-1.pdf"],
    ["convert 2-pages.pdf --to png", "2-pages.zip"],
  ])("pays for nothing that has no place, with --again: %s", async (line, result) => {
    await put(["a.jpg", "2-pages.pdf"]);
    await cli(line);
    const { exit, err } = await cli(`${line} --again`);
    expect(err).toMatch(new RegExp(`: ${result} exists\\. Pass --overwrite .* elsewhere\\.\n$`));
    expect({ exit, paid: api.paid }).toEqual({ exit: EXIT_FAILED, paid: 1 });
    expect((await cli(`${line} --again --overwrite`)).exit).toBe(EXIT_OK);
    expect(api.paid).toBe(2);
  });

  it.each([
    ["convert https://example.com/letter.docx --to pdf", "letter.pdf"],
    ["run compress-image a.jpg --out out/", "out/a.jpg"],
    ["run split-pdf 2-pages.pdf --each --out out", "out/2-pages-1.pdf"],
  ])("pays for nothing that has no place when a day later the work is done anew: %s", async (line, result) => {
    await put(["a.jpg", "2-pages.pdf"]);
    await cli(line);
    await writeFile(join(dir, result), "edited");
    api.forgetFiles();
    const { exit, err } = await cli(line);
    expect({ exit, err }).toEqual({ exit: EXIT_FAILED, err: expect.stringContaining(`${result} exists. Pass`) });
    expect({ paid: api.paid, file: await readFile(join(dir, result), "utf8") }).toEqual({ paid: 1, file: "edited" });
    expect((await cli(`${line} --overwrite`)).exit).toBe(EXIT_OK);
    expect(api.paid).toBe(2);
  });

  it("looks with --again where this run saves its results, not where others lie", async () => {
    await put(["a.jpg", "a.png", "b.jpg"]);
    // Somebody has worked on the result since.
    await cli("run compress-image b.jpg --out out/");
    await writeFile(join(dir, "out/b.jpg"), "edited");
    const { exit, err } = await cli("run compress-image b.jpg --out out/ --again");
    expect({ exit, err }).toEqual({ exit: EXIT_FAILED, err: expect.stringContaining("out/b.jpg exists. Pass") });
    expect({ paid: api.paid, file: await readFile(join(dir, "out/b.jpg"), "utf8") }).toEqual({
      paid: 1,
      file: "edited",
    });
    // Beside a picture of the same name the result kept the old ending. Alone it does not need it.
    await cli("run remove-background a.jpg a.png --out two/");
    expect((await readdir(join(dir, "two"))).sort()).toEqual(["a.jpg.png", "a.png"]);
    await rm(join(dir, "two/a.png"));
    expect((await cli("run remove-background a.jpg --out two/ --again")).exit).toBe(EXIT_OK);
    expect((await readdir(join(dir, "two"))).sort()).toEqual(["a.jpg.png", "a.png"]);
  });

  it("leaves a reference of your own as it is", async () => {
    await put(["letter.docx"]);
    await cli("convert letter.docx --to pdf --option reference=order-1042");
    expect(api.starts[0]?.options.reference).toBe("order-1042");
    await cli("convert letter.docx --to pdf --option reference=order-1042 --overwrite");
    expect(api.paid).toBe(1);
  });
});

describe("options and facts", () => {
  it("takes options in four ways, and shows a password nowhere", async () => {
    await put(["letter.docx"]);
    const env = { PDF_PASSWORD: "open sesame" };
    await cli("convert letter.docx -t .PDF -O dpi=300 -E password=PDF_PASSWORD", { env });
    expect(api.starts[0]?.options).toMatchObject({ to: "pdf", dpi: "300", password: "open sesame" });
    const stdin = '{"to":"pdf","password":"two\\nlines"}';
    const { out, err } = await cli("convert letter.docx --options - --out x.pdf --json", { env, stdin });
    expect(api.starts[1]?.options.password).toBe("two\nlines");
    await cli(["convert", "letter.docx", "--options", '{"dpi":300}', "--to", "pdf", "--out", "y.pdf"]);
    expect(api.starts[2]?.options.dpi).toBe("300");
    expect(out + err + api.starts.map(({ key }) => key)).not.toMatch(/sesame|lines/);
    // Nobody who reads a reference can try passwords on it without the key.
    await cli("convert letter.docx --options - --out z.pdf", { env: { NOVITORA_API_KEY: "nvt_live_eu_other" }, stdin });
    expect(api.starts[3]?.options.reference).not.toBe(api.starts[1]?.options.reference);
  });

  it("finds a slip before anything is sent", async () => {
    await put(["a.docx", "b.docx", "a.pdf", "b.jpg", "film.mp4", "film.srt", "in/a.docx"]);
    const slips: [line: string | string[], message: string, around?: Around][] = [
      ["convert a.docx --to pdf", "NOVITORA_API_KEY", { env: { NOVITORA_API_KEY: " " } }],
      ["convert a.docx --to pdf", "another character that no key has", { env: { NOVITORA_API_KEY: "hidden hidden" } }],
      [
        "convert a.docx --to pdf",
        "NOVITORA_BASE_URL has to be",
        { env: { NOVITORA_BASE_URL: "https://a:hidden@b.c" } },
      ],
      ["--api-key x convert a.docx --to pdf", "unknown option '--api-key'"],
      ["convert a.docx", "Say with --to"],
      ["convert --to pdf", "Say which files: paths, patterns, a folder or https:// links.\n"],
      ["convert a.docx --to mp5", 'We cannot make "mp5" files. `novitora formats`'],
      ["convert a.docx --to pdf -O dpi", "--option needs a name and a value"],
      ["convert a.docx --to pdf -O dpy=300", "convert has no option `dpy` when it makes pdf"],
      ["convert a.docx --to pdf -O file=x", "`file` is a file, not an option"],
      ["convert a.docx --to pdf -E password=NOPE", "NOPE is empty or not set"],
      [["convert", "a.docx", "--options", '{"password":"hidden"'], "--options is not JSON"],
      ["convert a.docx --to pdf -c 0", "whole number"],
      ["convert missing.docx --to pdf", "No file at missing.docx"],
      ["convert *.odt --to pdf --out x", 'No files match "*.odt".\n'],
      [["convert", "page-?.odt", "--to", "pdf"], 'No files match "page-?.odt"'],
      [
        "run compress-image ?.jpg --out B.JPG --overwrite",
        'No files match "?.jpg". Files that lie where the results go do not count.\n',
      ],
      ["convert ?.jpg --to pdf --together --out b.jpg", 'No files match "?.jpg"'],
      ["convert https:/hidden@files.example/a.docx --to pdf", "No file at https:/files.example/a.docx"],
      ["convert files.example/a.docx?hidden --to pdf", 'No files match "files.example/a.docx…"'],
      ["convert https:/files.example/a.docx?sign=hidden --to pdf", 'No files match "https:/files.example/a.docx…"'],
      ["convert me:hidden@files.example/a.docx#hidden --to pdf", "No file at files.example/a.docx…"],
      ["convert me:hidden@files/a.docx --to pdf", "No file at files/a.docx"],
      ["convert https//me:hidden@files.example/a.docx --to pdf", "No file at https/files.example/a.docx"],
      ["convert C:/in/a@b.docx --to pdf", "No file at C:/in/a@b.docx"],
      ["convert me:hid/hidden@files/a.docx --to pdf", "No file at me…"],
      ["convert files.example?to=a@b.example&sign=hidden --to pdf", 'No files match "files.example…"'],
      ["convert files.example?to=a:b@c&sign=hidden --to pdf", 'No files match "files.example…"'],
      ["convert /in/a.docx?sign=hidden --to pdf", 'No files match "/in/a.docx…"'],
      [["convert", "", "--to", "pdf", "--out", "x"], "empty name"],
      ["convert ftp://example.com/a.docx --to pdf", "has to start with https://"],
      ["convert in --to pdf", "in is a folder: say with --out"],
      ["convert in --to png --out x", "There is no file in in that can become png.\n"],
      [
        "convert . --to png --out b.jpg --together",
        "that convert takes. Files that lie where the results go do not count.\n",
      ],
      ["convert a.docx b.docx --to pdf --out x.pdf", "there are 2 results"],
      ["convert a.docx b.docx --to pdf --option file_name=x", "`file_name` names one result"],
      [["convert", "a.docx", "--to", "pdf", "--out", ""], "--out is empty"],
      ["convert a.docx --to pdf --out a.docx/x/", "a.docx is not a folder"],
      ["convert a.pdf --to png --each --out x.png", "--out has to be a folder"],
      ["run nonsense a.docx", "There is no tool `nonsense`"],
      ["run merge-pdf a.pdf --out x.pdf", "takes 2 to 50 files, not 1"],
      ["run merge-pdf a.pdf a.docx", "Say with --out what the one result becomes"],
      ["run split-pdf a.pdf --together", "--together does not fit"],
      ["run capture-webpage a.docx", "takes no files"],
      ["run capture-webpage", "needs --option url="],
      ["run clean-audio a.docx", "needs at least one of these options: loudness"],
      ["run make-speech", "Say which files: paths, patterns, a folder or https:// links. Or give --option text=….\n"],
      ["run make-speech --option text=", "Or give --option text=…"],
      ["run add-subtitles film.mp4", "needs --file subtitles=<path>"],
      ["run add-subtitles film.mp4 -F subtitles=film.srt -F subtitles=film.srt", "takes only one file as `subtitles`"],
      [
        "run add-subtitles film.mp4 -F subtitles=files.example/film.srt?sign=hidden",
        "No file at files.example/film.srt…",
      ],
      ["run blur-faces film.mp4 -F video=film.mp4", "stand after the name of the tool"],
    ];
    for (const [line, message, around] of slips) {
      const { exit, err } = await cli(line, around);
      expect({ line, exit, err }).toEqual({ line, exit: EXIT_USAGE, err: expect.stringContaining(message) });
      expect(err).not.toContain("hidden");
    }
    expect(api.starts).toHaveLength(0);
  });

  it("prints what a tool found out", async () => {
    await put(["a.pdf", "a-file-info.pdf", "in/a.pdf"]);
    expect(JSON.parse((await cli("run file-info a.pdf")).out)).toEqual({ format: "pdf" });
    expect(JSON.parse((await cli("run file-info a.pdf a-file-info.pdf")).out)).toHaveLength(2);
    // Nothing is saved, so two files may have the same name.
    const { out, err } = await cli("run file-info a.pdf in/a.pdf --out facts/");
    expect(JSON.parse(out)).toMatchObject([{ inputs: ["a.pdf"], data: { format: "pdf" } }, { inputs: ["in/a.pdf"] }]);
    expect(err).toContain("file-info makes no files");
  });

  it("prints one JSON list with --json, in the order of the files", async () => {
    await put(["a.docx", "damaged.docx"]);
    const { exit, out } = await cli("convert a.docx damaged.docx --to pdf --json --concurrency 1");
    expect(exit).toBe(EXIT_FAILED);
    expect(JSON.parse(out)).toMatchObject([
      { inputs: ["a.docx"], job_id: "job_1", status: "succeeded", outputs: ["a.pdf"], credits: 1, error: null },
      { inputs: ["damaged.docx"], status: "failed", outputs: [], error: { code: "file_damaged" } },
    ]);
  });

  it("only starts with --no-wait, and `jobs wait` gets the result", async () => {
    await put(["letter.docx"]);
    const start = () => cli("convert letter.docx --to pdf --no-wait");
    expect(await start()).toEqual({ exit: EXIT_OK, out: "job_1\n", err: "" });
    expect(await cli("jobs wait job_1 --out ./")).toEqual({ exit: EXIT_OK, out: "letter.pdf\n", err: "" });
    expect((await start()).out).toBe("job_1\n");
    await put(["a.pdf", "b.pdf"]);
    expect(lines((await cli("run file-info a.pdf b.pdf --no-wait")).out)).toEqual(["job_2", "job_3"]);
    // Whether the result can be saved it says at once, not after an hour of waiting.
    await put(["slow.docx"]);
    await cli("convert slow.docx --to pdf --no-wait");
    for (const wrong of ["", "a.pdf/x/"])
      expect((await cli([..."jobs wait job_4 --max-wait 0 --out".split(" "), wrong])).exit).toBe(EXIT_USAGE);
    expect((await cli("jobs wait job_4 --max-wait 0 --out a.pdf")).err).toContain("a.pdf exists");
  });

  it("never says that it is done without the result, also when the job does not list it", async () => {
    await put(["a.docx", "b.docx", "3-pages.pdf"]);
    await cli("convert a.docx b.docx --to pdf --no-wait --concurrency 1");
    await cli("convert 3-pages.pdf --to png --no-wait");
    const change = (id: string, make: (job: Job) => object) => {
      const job = api.jobs.get(id) as Job;
      Object.assign(job, make(job));
    };
    change("job_1", () => ({ outputs: [], download_url: null }));
    change("job_2", ({ outputs }) => ({ outputs: [{ ...outputs[0], label: "text" }] }));
    for (const [id, name] of Object.entries({ job_1: "a.pdf", job_2: "b.pdf" })) {
      expect((await cli(`jobs wait ${id} --out ./`)).out).toBe(`${name}\n`);
      expect((await cli(`jobs wait ${id} --out -`)).out).toBe(`${id} ${name}`);
    }
    change("job_3", () => ({ outputs: [] }));
    expect((await cli("jobs wait job_3 --out cover.png")).err).toContain("several files");
    expect((await cli("jobs wait job_3 --out -")).err).toContain("ZIP");
  });

  it("extra files alone are no result, also when the job does not list them", async () => {
    await put(["a.docx"]);
    await cli("convert a.docx --to pdf --no-wait");
    const job = api.jobs.get("job_1") as Job;
    Object.assign(job.outputs[0] as object, { label: "text" });
    Object.assign(job, { outputs: [], download_url: null, data: { pages: 1 } });
    for (const out of ["./", "-"]) {
      const { exit, out: said } = await cli(`jobs wait job_1 --out ${out}`);
      expect({ exit, said: JSON.parse(said) }).toEqual({ exit: EXIT_OK, said: { pages: 1 } });
    }
    expect(await all()).toEqual(["a.docx"]);
  });

  it("runs a tool that is newer than itself, and one with a file beside the main one", async () => {
    await put(["film.mp4", "film.srt"]);
    await cli("run blur-faces film.mp4");
    await cli("run draw-chart --option title=Sales");
    await cli("run add-subtitles film.mp4 --file subtitles=film.srt --out done.mp4");
    await cli("run merge-pdf job_1 --out all.pdf"); // a job gives all its files, so one can be enough
    expect(api.starts.map(({ files }) => files)).toEqual([
      [["video", "film.mp4"]],
      [],
      [
        ["file", "film.mp4"],
        ["subtitles", "film.srt"],
      ],
      [["files", "job_1"]],
    ]);
  });

  it("takes a text in the place of a file, and pays once for the same one", async () => {
    const speak = (text: string, ...more: string[]) => cli(["run", "make-speech", "--option", `text=${text}`, ...more]);
    expect(await speak("It is ready.")).toEqual({ exit: EXIT_OK, out: "speech.mp3\n", err: "" });
    expect(api.starts[0]).toMatchObject({ files: [], options: { text: "It is ready." } });
    expect((await speak("It is ready.")).err).toContain("here already");
    // The result of another text has the same name. To save it elsewhere costs nothing more.
    expect((await speak("It is late.")).err).toContain("speech.mp3 exists");
    expect((await speak("It is late.", "--out", "late.mp3")).out).toBe("late.mp3\n");
    expect(api.paid).toBe(2);
    await put(["letter.docx"]);
    expect((await cli("run make-speech letter.docx")).out).toBe("letter-make-speech.mp3\n");
    const sentence = "https://a.example is our page.";
    expect((await speak(sentence, "--no-wait")).out).toBe((await speak(sentence, "--no-wait")).out);
    // What stands behind a link can have changed, also when an option has it.
    const starts = ["run capture-webpage -O url=https://a.example", "run make-speech -O text=https://a.example"];
    for (const line of starts) {
      const { out } = await cli(`${line} --no-wait`);
      expect((await cli(`${line} --no-wait`)).out).not.toBe(out);
    }
  });
});

describe("when something fails", () => {
  it("goes on with the other files, and counts at the end", async () => {
    await put(["in/a.docx", "in/b-damaged.docx", "in/c.docx"]);
    const { exit, out, err } = await cli("convert in --to pdf --out out");
    expect({ exit, out: lines(out) }).toEqual({ exit: EXIT_FAILED, out: ["out/a.pdf", "out/c.pdf"] });
    expect(err).toBe("novitora: in/b-damaged.docx: The file is damaged.\nnovitora: 2 of 3 files done, 1 failed.\n");
  });

  it.skipIf(isRoot || isWindows)("tells which file it may not read, and where it may not save", async () => {
    await put(["in/a.docx", "in/b.docx", "locked/x"]);
    await chmod(join(dir, "in/a.docx"), 0o000);
    const read = await cli("convert in --to pdf --out out");
    expect(read).toMatchObject({
      exit: EXIT_FAILED,
      out: "out/b.pdf\n",
      err: expect.stringContaining("in/a.docx: EACC"),
    });
    await chmod(join(dir, "locked"), 0o555);
    const save = await cli("convert in/b.docx --to txt --out locked/new/");
    await chmod(join(dir, "locked"), 0o755);
    expect(save).toMatchObject({ exit: EXIT_USAGE, err: expect.stringContaining("locked: it is not writable") });
    expect(api.starts).toHaveLength(1);
    for (const line of ["convert in/b.docx --to txt", "run file-info in/b.docx"]) await cli(`${line} --no-wait`);
    await chmod(dir, 0o555);
    const [file, facts] = [await cli("jobs wait job_2"), await cli("jobs wait job_3")];
    await chmod(dir, 0o755);
    expect(file).toMatchObject({ exit: EXIT_USAGE, err: expect.stringContaining("not writable. Say with --out") });
    expect(facts).toMatchObject({ exit: EXIT_OK, out: expect.stringContaining("format") });
  });

  it("sends nothing more once the answer would be the same for every file", async () => {
    await put(["in/a.docx", "in/b.docx", "in/c.docx"]);
    const later = { "retry-after": "3600" };
    const answers: [answer: Refusal, exit: number, starts: number][] = [
      [{ status: 401, code: "invalid_credentials" }, EXIT_REFUSED, 1],
      [{ status: 402, code: "insufficient_credits" }, EXIT_REFUSED, 1],
      [{ status: 403, code: "account_blocked" }, EXIT_REFUSED, 1],
      [{ status: 429, code: "unpaid_limit_reached", headers: later }, EXIT_REFUSED, 1],
      [{ status: 422, code: "invalid_option" }, EXIT_FAILED, 1],
      [{ status: 503, code: "temporarily_unavailable", headers: later }, EXIT_FAILED, 1],
      [{ status: 402, code: "max_credits_reached" }, EXIT_FAILED, 3],
      [{ status: 422, code: "option_not_supported" }, EXIT_FAILED, 3],
    ];
    for (const [answer, code, starts] of answers) {
      api.starts.length = 0;
      api.onStart = () => answer;
      // A limit that passes is waited out, but not for longer than this.
      const { exit, err } = await cli("convert in --to pdf --out out --concurrency 1 --max-wait 60");
      expect({ answer, exit, starts: api.starts.length }).toEqual({ answer, exit: code, starts });
      expect(err).toContain(`about ${answer.code} (request req_1)`);
      if (starts === 1) expect(err).toContain("0 of 3 files done, 1 failed, 2 not sent");
    }
  });

  it("knows a job that ran out of credits", async () => {
    await put(["broke.docx"]);
    expect((await cli("convert broke.docx --to pdf")).exit).toBe(EXIT_REFUSED);
  });

  it("has an exit code of its own for a job that takes too long", async () => {
    await put(["a.docx", "slow.docx"]);
    const { exit, out, err } = await cli("convert a.docx slow.docx --to pdf --max-wait 0 --concurrency 1");
    expect({ exit, out }).toEqual({ exit: EXIT_NOT_READY, out: "a.pdf\n" });
    expect(err).toContain("novitora jobs wait job_2 --out <path>");
    expect(err).toContain("1 of 2 files done, 1 not ready yet.");
    expect((await cli("jobs wait job_2 --max-wait 0")).exit).toBe(EXIT_NOT_READY);
  });

  it.skipIf(isWindows)("lets no file name steer the terminal", async () => {
    const name = "a\u001b[2J\n::error::damaged.docx";
    await put([name]);
    expect((await cli(["convert", name, "--to", "pdf"])).err).toBe(
      "novitora: a [2J ::error::damaged.docx: The file is damaged.\n",
    );
    // The name of the result is what is printed, so a script finds it, and so does a second run.
    await put(["in\n::error::/b\u001b[2J\n::error::.docx"]);
    const found = "in ::error::/b [2J ::error::.pdf\n";
    expect((await cli(["convert", "in*/*.docx", "--to", "pdf"])).out).toBe(found);
    expect(await cli(["convert", "in*/*.docx", "--to", "pdf"])).toMatchObject({
      out: found,
      err: expect.stringContaining("here already"),
    });
    expect(await readdir(join(dir, "in\n::error::"))).toContain("b [2J ::error::.pdf");
    await put(["sub\nfolder/c.docx"]);
    const { out } = await cli(["convert", "sub*/c.docx", "--to", "pdf", "--out", "out"]);
    expect({ out, made: await readdir(join(dir, "out")) }).toEqual({
      out: "out/sub folder/c.pdf\n",
      made: ["sub folder"],
    });
  });
});

describe("the other commands", () => {
  it("lists tools and formats, without a key", async () => {
    const around = { env: { NOVITORA_API_KEY: undefined } };
    expect((await cli("tools", around)).out).toContain("merge-pdf          About merge-pdf\n");
    const { out } = await cli("tools convert --to jpeg", around);
    expect(out).toContain("files  (up to 50 files: heic, jpg, png, webp)");
    expect(out).toContain("to  (jpg, required)");
    expect((await cli("formats --from docx", around)).out).toBe("docx -> pdf, txt\n");
    expect((await cli("formats --to webp", around)).out).toBe("heic -> webp\njpg -> webp\npng -> webp\nwebp -> webp\n");
    expect((await cli("formats --from docx --to png", around)).exit).toBe(EXIT_FAILED);
    expect(api.requests.some(({ headers }) => headers.has("authorization"))).toBe(false);
  });

  it("reads, cancels and deletes jobs, and shows the account", async () => {
    await put(["a.docx", "slow.docx", "damaged.docx"]);
    await cli("convert a.docx slow.docx damaged.docx --to pdf --no-wait --concurrency 1");
    expect(lines((await cli("jobs list --limit 2")).out).map((line) => line.split("  ")[0])).toEqual([
      "job_2",
      "job_3",
    ]);
    expect(JSON.parse((await cli("jobs get job_1")).out)).toMatchObject({ id: "job_1", status: "succeeded" });
    expect((await cli("jobs get job_3")).exit).toBe(EXIT_FAILED);
    expect((await cli("jobs cancel job_2")).out).toBe("canceled\n");
    expect((await cli("jobs delete job_1")).out).toBe("deleted\n");
    expect(await cli("jobs wait job_1")).toMatchObject({ exit: EXIT_FAILED, err: expect.stringContaining("req_1") });
    expect(JSON.parse((await cli("account")).out)).toMatchObject({ credits: { available: 5 } });
  });

  it("prints no text of somebody else as a command for the terminal", async () => {
    const odd = "\u001b[2J\u009b\u202e\r";
    const names = { name: `x${odd}`, title: odd, description: `One.\nTwo.${odd}`, docs_url: odd };
    const field = { name: odd, accepts: [odd], min_files: 0, max_files: 1, required: false };
    const input_schema = { properties: { [odd]: { type: "string", description: odd, enum: [odd], default: odd } } };
    const tool = { ...names, file_fields: [field], needs_one_of: [odd], input_schema, settings_schema: {} };
    const lists = { warnings: [], outputs: [], inputs: [], data: null, credits: 0 };
    const job = { id: `job_1${odd}`, tool: odd, status: `succeeded${odd}`, created_at: odd, ...lists };
    const fetch = async (address: string, init?: RequestInit) => {
      const { pathname } = new URL(new Request(address, init).url);
      if (pathname.startsWith("/v1/tools/") && init?.method !== "POST")
        return Response.json(pathname.endsWith("x") ? tool : { ...tool, needs_one_of: [] });
      if (init?.method === "POST" || pathname.startsWith("/v1/jobs/")) return Response.json(job);
      const all = pathname === "/v1/jobs" ? job : { ...tool, converts_to: [odd] };
      return Response.json({ data: [all], next_cursor: null });
    };
    Object.assign(api, { fetch });
    for (const line of [
      "tools",
      "tools x",
      "tools --json",
      "formats",
      "formats --json",
      "jobs list",
      "jobs list --json",
      "jobs get job_1",
      "jobs cancel job_1",
      "account",
      "run draw-chart --no-wait",
      "run draw-chart --no-wait --json",
    ]) {
      const { exit, out, err } = await cli(line);
      expect({ line, exit, err }).toEqual({ line, exit: EXIT_OK, err: "" });
      expect(out).not.toMatch(/[^\P{Cc}\n]|\u202e/u);
    }
    // Many tools, one with a name of a page, and a job that says nothing about its data.
    const many = Array.from({ length: 200_000 }, () => ({ name: "a", title: "" }));
    Object.assign(api, {
      fetch: async () => Response.json({ data: [{ name: "b".repeat(1000), title: "" }, ...many] }),
    });
    const list = await cli("tools");
    expect([list.exit, list.err]).toEqual([EXIT_OK, ""]);
    expect(list.out.length).toBeLessThan(200_000 * 100);
    Object.assign(api, { fetch });
    const event = { type: "job.succeeded", data: { ...job, id: `${job.id}\n` } } as unknown as Parameters<
      typeof lineOf
    >[0];
    expect(lineOf(event, { status: 200, text: odd })).toMatch(/^[^\p{Cc}\u202e]+\n$/u);
    expect((await cli("tools x")).out).toContain("One.\nTwo.");
    expect(JSON.parse((await cli("tools x --json")).out.replaceAll("/", "\\"))).toMatchObject({ name: `x${odd}` });
  });

  it("knows its version and shows how it is used", async () => {
    expect(await cli("--version")).toEqual({ exit: EXIT_OK, out: `${VERSION}\n`, err: "" });
    expect((await cli("run --help")).out).toContain("--concurrency <number>");
    expect((await cli("nonsense")).exit).toBe(EXIT_USAGE);
  });
});

describe("pipes", () => {
  it("reads a file from the pipe and writes the result into it", async () => {
    const line = "convert - --from .DOCX --to pdf --out -";
    expect(await cli(line, { piped: ["a", "b"] })).toEqual({ exit: EXIT_OK, out: "job_1 stdin.pdf", err: "" });
    expect(api.starts[0]).toMatchObject({ files: [["file", "stdin.docx"]], options: { from_format: "docx" } });
    // The same bytes are the same work, other bytes are not.
    expect((await cli(line, { piped: ["ab"] })).out).toBe("job_1 stdin.pdf");
    expect((await cli(line, { piped: ["abc"] })).out).toBe("job_2 stdin.pdf");
    expect(api.paid).toBe(2);
    expect(await all()).toEqual([]);
    // A tool that has no option for the format hears it from the name.
    expect((await cli("run compress-image - --from png --out small.png", { piped: ["x"] })).out).toBe("small.png\n");
    expect(api.starts.at(-1)).toMatchObject({ files: [["file", "stdin.png"]] });
    expect(api.starts.at(-1)?.options).not.toHaveProperty("from_format");
    await put(["a.pdf"]);
    expect((await cli("run merge-pdf a.pdf - --from pdf --out all.pdf", { piped: ["x"] })).exit).toBe(EXIT_OK);
    expect(api.starts.at(-1)?.files.map(([, name]) => name)).toEqual(["a.pdf", "stdin.pdf"]);
    expect((await cli("convert - --from docx --to pdf", { piped: ["y"] })).out).toBe("stdin.pdf\n");
  });

  it("leaves nothing of the pipe behind", async () => {
    const before = process.env.TMPDIR;
    await mkdir(join(dir, "tmp"));
    vi.stubEnv("TMPDIR", join(dir, "tmp"));
    vi.stubEnv("TEMP", join(dir, "tmp"));
    try {
      let there: string[] = [];
      const start = api.fetch;
      Object.assign(api, {
        fetch: async (...args: Parameters<typeof start>) => {
          if (args[1]?.method === "POST") there = await all();
          return start(...args);
        },
      });
      await cli("convert - --from docx --to pdf --out -", { piped: ["a"] });
      expect(there).toHaveLength(1);
      await cli("convert - --from docx --to pdf --out -", { piped: [] });
      expect(await readdir(join(dir, "tmp"))).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      expect(process.env.TMPDIR).toBe(before);
    }
  });

  it("writes any result into the pipe, and says what else it has to say beside it", async () => {
    await put(["12-pages.pdf", "a.docx"]);
    const zip = await cli("run split-pdf 12-pages.pdf --option every=6 --out -");
    expect(zip).toMatchObject({ exit: EXIT_OK, err: expect.stringContaining("a ZIP goes into the pipe") });
    expect(zip.out.slice(0, 2)).toBe("PK");
    expect(JSON.parse((await cli("run file-info a.docx --out -")).out)).toEqual({ format: "pdf" });
    expect((await cli("run capture-webpage -O url=https://a.example --out -")).out).toContain("page.png");
    await cli("convert a.docx --to pdf --no-wait");
    expect((await cli("jobs wait job_4 --out -")).out).toBe("job_4 a.pdf");
    // A file in the folder with the name of the result is in nobody's way.
    await put(["a.pdf"]);
    expect((await cli("convert a.docx --to pdf --out -")).out).toBe("job_4 a.pdf");
    expect(await read("a.pdf")).toBe("about a.pdf");
  });

  it("shows text on a screen, and nothing else", async () => {
    await put(["a.docx"]);
    const isTerminal = { stdin: true, stdout: true };
    expect((await cli("convert a.docx --to txt --out -", { isTerminal })).out).toBe("job_1 a.txt");
    await put(["12-pages.pdf"]);
    const line = "run split-pdf 12-pages.pdf --option every=6 --out -";
    const { exit, out, err } = await cli(line, { isTerminal });
    expect({ exit, out }).toEqual({ exit: EXIT_FAILED, out: "" });
    expect(err).toContain("no text");
    expect(err).toContain("jobs wait job_2");
  });

  it("is content when the reader has enough", async () => {
    await put(["a.docx"]);
    const onBytes = () => {
      throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    };
    expect(await cli("convert a.docx --to pdf --out -", { onBytes })).toEqual({ exit: EXIT_OK, out: "", err: "" });
  });

  it("lets no result steer the screen", async () => {
    await put(["a.docx"]);
    const real = api.fetch;
    // The sign for `clear the screen` comes in two pieces, and so does the letter behind it.
    const body = () =>
      new ReadableStream({
        start(to) {
          for (const piece of [[97, 98], [27], [91, 50, 74, 9, 0xd0], [0xb6, 10, 0xe9]])
            to.enqueue(Uint8Array.from(piece));
          to.close();
        },
      });
    Object.assign(api, {
      fetch: async (...args: Parameters<typeof real>) => {
        const answer = await real(...args);
        return answer.headers.get("content-type")?.includes("json") ? answer : new Response(body(), answer);
      },
    });
    const line = "convert a.docx --to txt --out -";
    const shown = await cli(line, { isTerminal: { stdin: true, stdout: true } });
    expect(shown).toMatchObject({ exit: EXIT_OK, err: "" });
    expect(Buffer.from(shown.out, "latin1").toString()).toBe("ab\uFFFD[2J\tж\n\uFFFD");
    expect((await cli(line)).out).toContain("\u001b[2J");
  });

  it("stops while the reader takes nothing", async () => {
    await put(["a.docx"]);
    const stop = new AbortController();
    const onBytes = () => {
      setTimeout(() => stop.abort(), 5);
      return new Promise<void>(() => {});
    };
    const { exit } = await cli("convert a.docx --to pdf --out -", { onBytes, signal: stop.signal });
    expect(exit).toBe(EXIT_STOPPED);
  });

  it("writes down what came through it by its bytes, and keeps to the limit", async () => {
    const line = "convert - --from docx --to pdf --out out/ --overwrite --record run.jsonl";
    expect((await cli(line, { piped: ["a"] })).out).toBe("out/stdin.pdf\n");
    const again = await cli(line, { piped: ["a"] });
    expect(again).toMatchObject({ exit: EXIT_OK, err: expect.stringContaining("1 file is done already") });
    expect(api.starts).toHaveLength(1);
    expect((await cli(line, { piped: ["b"] })).exit).toBe(EXIT_OK);
    expect(api.starts).toHaveLength(2);
    expect(await read("run.jsonl")).toContain('"path":"-","name":"stdin.docx","sha256":"');
    // What is done already is not paid for the pipe either.
    const show = "convert - --from docx --to pdf --out -";
    const least = await cli(`${show} --dry-run`, { piped: ["b"] });
    expect(least).toMatchObject({ exit: EXIT_OK, out: "", err: expect.stringContaining("Nothing would be started") });
    expect((await cli(`${show} --max-credits 1`, { piped: ["c"] })).out).toContain("stdin.pdf");
    expect((await cli(`${show} --max-credits 9`, { piped: ["c"] })).out).toContain("stdin.pdf");
    expect(api.paid).toBe(3);
  });

  it("sends nothing when the place of the result is taken", async () => {
    const line = "convert - --from docx --to pdf";
    expect((await cli(line, { piped: ["a"] })).out).toBe("stdin.pdf\n");
    const { exit, err } = await cli(line, { piped: ["b"] });
    expect({ exit, err }).toEqual({ exit: EXIT_FAILED, err: expect.stringContaining("stdin.pdf exists") });
    expect(api.starts).toHaveLength(1);
    await put(["old/stdin.docx"]);
    const both = await cli("convert - old/stdin.docx --from docx --to pdf --out new/", { piped: [] });
    expect(both).toMatchObject({ exit: EXIT_USAGE, err: expect.stringContaining("the same names") });
  });

  it("refuses what no pipe can do, before anything is sent", async () => {
    await put(["a.docx", "b.docx", "film.mp4"]);
    const wrong: [line: string, says: string, around?: Around][] = [
      ["convert - --to pdf", "--from"],
      ["convert - --from docx --to pdf", "Nothing came through the pipe", { piped: [] }],
      ["convert - --from docx --to pdf", "there is none", { isTerminal: { stdin: true, stdout: true } }],
      ["convert - - --from docx --to pdf --out x", "only once"],
      ["convert - --from docx --options - --to pdf", "a file or the options"],
      ["run add-subtitles film.mp4 --file subtitles=-", "not one of --file"],
      ["convert a.docx b.docx --to pdf --out -", "one result"],
      ["convert - a.docx --from docx --to pdf --out -", "one result", { piped: [] }],
      ["convert - a.docx --from docx --to pdf --out all.pdf", "is one file", { piped: [] }],
      ["convert - a.docx --from docx --to pdf --each", "--out", { piped: [] }],
      ["run merge-pdf - --from pdf --out all.pdf", "takes 2 to", { piped: [] }],
      ["convert a.docx --to pdf --out - --json", "standard output"],
      ["convert a.docx --to pdf --out - --no-wait", "--no-wait"],
      ["convert a.docx --to pdf --out - --each", "--each"],
      ["convert a.docx --to pdf --out - --record run.jsonl", "--record does not go with --out -"],
      ["convert - --from docx --to pdf --out x/ --watch", "looks at folders"],
      ["convert . --to pdf --out - --watch", "needs a folder"],
      ["jobs wait job_1 --out - --json", "standard output"],
    ];
    for (const [line, says, around = { piped: ["x"] }] of wrong) {
      const { exit, err } = await cli(line, around);
      expect({ line, exit, err }).toEqual({ line, exit: EXIT_USAGE, err: expect.stringContaining(says) });
    }
    expect(api.starts).toEqual([]);
  });

  it("does not read a pipe that never ends to its end", async () => {
    const real = api.fetch;
    Object.assign(api, {
      fetch: async (...args: Parameters<typeof real>) => {
        const answer = await real(...args);
        if (!String(args[0]).includes("/v1/tools/convert")) return answer;
        return Response.json({ ...((await answer.json()) as object), max_file_size: 3 });
      },
    });
    const { exit, err } = await cli("convert - --from docx --to pdf", { piped: ["ab", "cd", "ef"] });
    expect({ exit, err }).toEqual({ exit: EXIT_USAGE, err: expect.stringContaining("More than 3 bytes") });
  });
});

describe("--json", () => {
  it("answers in JSON when the line is wrong, the key is refused or somebody stops it", async () => {
    const wrong = (await cli("convert nowhere.docx --to pdf --json")).out;
    expect(JSON.parse(wrong)).toMatchObject([
      { inputs: [], job_id: null, status: "not_started", error: { code: "wrong_command" } },
    ]);
    for (const line of ["convert --nonsense --json", "run --json", "jobs wait --json", "convert a --max-wait x --json"])
      expect(JSON.parse((await cli(line)).out)).toMatchObject([{ error: { code: "wrong_command" } }]);
    for (const line of ["nonsense --json", "tools nonsense --json", "jobs list --limit x --json", "doctor x --json"])
      expect(JSON.parse((await cli(line)).out)).toMatchObject({ error: { code: "wrong_command" } });
    expect(JSON.parse((await cli("jobs get job_9 --json")).out)).toMatchObject({
      error: { code: "not_found", request_id: "req_1" },
    });
    const signal = AbortSignal.abort();
    expect(await cli("convert a.docx --to pdf --json", { signal })).toMatchObject({
      exit: EXIT_STOPPED,
      out: expect.stringContaining('"stopped"'),
    });
    // Without it nothing but the results goes to the standard output.
    expect((await cli("convert nowhere.docx --to pdf")).out).toBe("");
    // Behind `--` it is the name of a file.
    expect((await cli("convert --to pdf -- --json")).out).toBe("");
  });

  it("has one form for everything about jobs, the account, tools and formats", async () => {
    await put(["a.docx", "slow.docx", "damaged.docx"]);
    await cli("convert a.docx slow.docx damaged.docx --to pdf --no-wait --concurrency 1 --json");
    const wait = async (line: string) => {
      const { exit, out } = await cli(`jobs wait ${line} --json`);
      return { exit, ...JSON.parse(out)[0] };
    };
    expect(await wait("job_1")).toMatchObject({ exit: EXIT_OK, inputs: ["a.docx"], outputs: ["a.pdf"], error: null });
    expect(await wait("job_1")).toMatchObject({ exit: EXIT_FAILED, job_id: "job_1", error: { code: null } });
    expect(await wait("job_2 --max-wait 0")).toMatchObject({ exit: EXIT_NOT_READY, status: "running" });
    expect(await wait("job_3")).toMatchObject({ exit: EXIT_FAILED, error: { code: "file_damaged" } });
    for (const line of ["jobs list", "jobs get job_1", "jobs cancel job_2", "jobs delete job_1", "account"])
      expect((await cli(`${line} --json`)).exit).toBe(EXIT_OK);
    for (const line of ["tools", "tools convert", "formats"]) expect((await cli(`${line} --json`)).exit).toBe(EXIT_OK);
  });

  it("only ever adds to its form", () => {
    type Form = { [key: string]: unknown };
    const isForm = (value: unknown): value is Form => typeof value === "object" && value !== null;
    /** Everything that a program can build on, by its place in the schema. */
    const promises = (form: Form, place = ""): string[] =>
      Object.entries(form).flatMap(([name, value]) => {
        if (name === "description" || name === "title") return [];
        if (name === "required" || name === "enum" || name === "type")
          return [value].flat().map((one) => `${place}/${name}: ${one}`);
        if (Array.isArray(value)) return value.flatMap((one) => (isForm(one) ? promises(one, `${place}/${name}`) : []));
        return isForm(value)
          ? [`${place}/${name}`, ...promises(value, `${place}/${name}`)]
          : [`${place}/${name}: ${value}`];
      });
    const now = new Set(promises(SCHEMA));
    expect(promises(FIRST).filter((one) => !now.has(one))).toEqual([]);
  });
});

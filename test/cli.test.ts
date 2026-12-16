// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, run } from "../src/program.js";
import { VERSION } from "../src/version.js";

const SAMPLE = join(import.meta.dirname, "fixtures", "sample.png");

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  form?: FormData;
}

type Route = (call: Call) => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const done = (id: string, fileName: string) =>
  json({ statusCode: 200, status: "completed", fileId: id, fileName, downloadLink: `https://files.test/${id}` });

/** A fake API: answers conversions with `onConvert`, downloads with the bytes `RESULT:<id>`. */
const fakeApi = (onConvert: Route, extra: Record<string, Route> = {}) => {
  const calls: Call[] = [];
  let seq = 0;
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      headers: new Headers(init?.headers),
      form: init?.body instanceof FormData ? init.body : undefined,
    };
    calls.push(call);
    if (url.host === "files.test") return new Response(`RESULT:${url.pathname.slice(1)}`);
    for (const [prefix, route] of Object.entries(extra)) {
      if (url.pathname.startsWith(prefix)) return route(call);
    }
    if (url.pathname.startsWith("/v1/convert/")) {
      seq += 1;
      return onConvert({ ...call, url: new URL(`${url}#${seq}`) });
    }
    return json({ statusCode: 404, message: "Not found" }, 404);
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
};

const fileOf = (call: Call | undefined): File => {
  const file = call?.form?.get("file");
  if (!(file instanceof File)) throw new Error("the request carried no file");
  return file;
};

const capture = () => {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) },
    out: () => out.join(""),
    err: () => err.join(""),
  };
};

let dir: string;
const env = { NOVITORA_API_KEY: "ak_test" };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "novitora-cli-"));
});

const cli = (argv: string[], api: ReturnType<typeof fakeApi>, extraEnv: Record<string, string | undefined> = env) => {
  const output = capture();
  const code = run(argv, {
    client: { fetch: api.fetch, baseURL: "https://api.test" },
    io: output.io,
    env: extraEnv,
    cwd: dir,
  });
  return code.then((exit) => ({ exit, out: output.out(), err: output.err() }));
};

describe("novitora convert", () => {
  it("saves the result next to the input and prints its path", async () => {
    await copyFile(SAMPLE, join(dir, "photo.png"));
    const api = fakeApi(() => done("f1", "photo.webp"));
    const result = await cli(["convert", "photo.png", "--to", "webp"], api);
    expect(result).toMatchObject({ exit: EXIT_OK, out: `${join(dir, "photo.webp")}\n`, err: "" });
    expect(await readFile(join(dir, "photo.webp"), "utf8")).toBe("RESULT:f1");
    const [convert, download] = api.calls;
    expect(convert?.url.pathname).toBe("/v1/convert/png/webp");
    expect(convert?.headers.get("x-api-key")).toBe("ak_test");
    expect(fileOf(convert).size).toBe((await readFile(SAMPLE)).length);
    expect(download?.headers.get("x-api-key")).toBeNull();
  });

  it("expands globs, writes into --out and reports JSON", async () => {
    await writeFile(join(dir, "a.md"), "# A");
    await writeFile(join(dir, "b.md"), "# B");
    await writeFile(join(dir, "skip.txt"), "x");
    let n = 0;
    const api = fakeApi(() => {
      n += 1;
      return done(`f${n}`, "converted.pdf");
    });
    const result = await cli(["convert", "*.md", "--to", "pdf", "--out", "build/pdf", "--json"], api);
    expect(result.exit).toBe(EXIT_OK);
    const report = JSON.parse(result.out) as { input: string; output: string; status: string }[];
    expect(report.map((r) => [r.input, r.output, r.status])).toEqual([
      [join(dir, "a.md"), join(dir, "build/pdf/a.pdf"), "completed"],
      [join(dir, "b.md"), join(dir, "build/pdf/b.pdf"), "completed"],
    ]);
    expect(api.calls.filter((c) => c.url.pathname.startsWith("/v1/convert/md/pdf"))).toHaveLength(2);
  });

  it("names the result with the extension the API gives it", async () => {
    await writeFile(join(dir, "deck.pdf"), "%PDF");
    const api = fakeApi(() => done("f1", "deck.zip"));
    const result = await cli(["convert", "deck.pdf", "--to", "png"], api);
    expect(result.out).toBe(`${join(dir, "deck.zip")}\n`);
  });

  it("sends --option values as form fields", async () => {
    await copyFile(SAMPLE, join(dir, "photo.png"));
    const api = fakeApi(() => done("f1", "photo.jpg"));
    await cli(["convert", "photo.png", "-t", "jpg", "-O", "resizeWidth=32", "--option", "stripMetadata=true"], api);
    expect(api.calls[0]?.form?.get("resizeWidth")).toBe("32");
    expect(api.calls[0]?.form?.get("stripMetadata")).toBe("true");
  });

  it("keeps going when one file fails and exits 1", async () => {
    await writeFile(join(dir, "good.md"), "# ok");
    await writeFile(join(dir, "bad.md"), "# no");
    const api = fakeApi((call) => {
      const name = fileOf(call).name;
      return name === "bad.md"
        ? json({ statusCode: 422, status: "failed", fileId: "f2", message: "Conversion failed" }, 422)
        : done("f1", "good.pdf");
    });
    const result = await cli(["convert", "good.md", "bad.md", "--to", "pdf"], api);
    expect(result.exit).toBe(EXIT_FAILED);
    expect(result.out).toBe(`${join(dir, "good.pdf")}\n`);
    expect(result.err).toContain("bad.md: Conversion failed");
  });

  it("refuses to overwrite unless asked, and pre-checks an exact --out path before calling the API", async () => {
    await copyFile(SAMPLE, join(dir, "photo.png"));
    await writeFile(join(dir, "photo.webp"), "old");
    const api = fakeApi(() => done("f1", "photo.webp"));
    const preRefused = await cli(["convert", "photo.png", "--to", "webp", "-o", "photo.webp"], api);
    expect(preRefused.exit).toBe(EXIT_FAILED);
    expect(preRefused.err).toContain("--overwrite");
    expect(api.calls).toHaveLength(0);
    const refused = await cli(["convert", "photo.png", "--to", "webp"], api);
    expect(refused.exit).toBe(EXIT_FAILED);
    expect(refused.err).toContain("--overwrite");
    expect(await readFile(join(dir, "photo.webp"), "utf8")).toBe("old");
    const replaced = await cli(["convert", "photo.png", "--to", "webp", "--overwrite"], api);
    expect(replaced.exit).toBe(EXIT_OK);
    expect(await readFile(join(dir, "photo.webp"), "utf8")).toBe("RESULT:f1");
  });

  it("allows a conversion whose API extension differs from --to even when <stem>.<to> exists", async () => {
    await writeFile(join(dir, "deck.pdf"), "%PDF-1.4");
    await writeFile(join(dir, "deck.png"), "unrelated");
    const api = fakeApi(() => done("z1", "deck.zip"));
    const result = await cli(["convert", "deck.pdf", "--to", "png"], api);
    expect(result).toMatchObject({ exit: EXIT_OK, out: `${join(dir, "deck.zip")}\n` });
    expect(await readFile(join(dir, "deck.png"), "utf8")).toBe("unrelated");
  });

  it("converts a literal file name with brackets instead of treating it as a glob", async () => {
    await copyFile(SAMPLE, join(dir, "scan[1].png"));
    const api = fakeApi(() => done("b1", "scan[1].webp"));
    const result = await cli(["convert", "scan[1].png", "--to", "webp"], api);
    expect(result).toMatchObject({ exit: EXIT_OK, out: `${join(dir, "scan[1].webp")}\n` });
  });

  it("sends no API key with --signed-url even when NOVITORA_API_KEY is set", async () => {
    await copyFile(SAMPLE, join(dir, "photo.png"));
    const api = fakeApi(() => done("s1", "photo.webp"));
    const result = await cli(
      ["convert", "photo.png", "--signed-url", "https://api.test/v1/convert/png/webp?sig=abc"],
      api,
      { NOVITORA_API_KEY: "ak_live_should_not_be_sent" },
    );
    expect(result.exit).toBe(EXIT_OK);
    expect(api.calls[0]?.headers.has("x-api-key")).toBe(false);
  });

  it("writes one file to the exact --out path", async () => {
    await copyFile(SAMPLE, join(dir, "photo.png"));
    const api = fakeApi(() => done("f1", "photo.webp"));
    const result = await cli(["convert", "photo.png", "--to", "webp", "-o", "out/hero.webp"], api);
    expect(result.out).toBe(`${join(dir, "out/hero.webp")}\n`);
  });

  it("explains a missing key, a missing --to, a bad option and an empty glob with exit 2", async () => {
    await copyFile(SAMPLE, join(dir, "photo.png"));
    const api = fakeApi(() => done("f1", "x.webp"));
    const noKey = await cli(["convert", "photo.png", "--to", "webp"], api, {});
    expect(noKey).toMatchObject({ exit: EXIT_USAGE });
    expect(noKey.err).toContain("NOVITORA_API_KEY");
    expect((await cli(["convert", "photo.png"], api)).err).toContain("--to");
    expect((await cli(["convert", "photo.png", "--to", "webp", "-O", "dpi"], api)).exit).toBe(EXIT_USAGE);
    const empty = await cli(["convert", "*.docx", "--to", "pdf"], api);
    expect(empty).toMatchObject({ exit: EXIT_USAGE });
    expect(empty.err).toContain('No files match "*.docx"');
    expect((await cli(["convert", "missing.png", "--to", "webp"], api)).exit).toBe(EXIT_USAGE);
    expect(api.calls).toHaveLength(0);
  });

  it("prints the job id with --no-wait when the API is still working", async () => {
    await copyFile(SAMPLE, join(dir, "photo.png"));
    const api = fakeApi(() =>
      json({ statusCode: 202, status: "processing", fileId: "f7", statusUrl: "/v1/jobs/f7" }, 202),
    );
    const result = await cli(["convert", "photo.png", "--to", "webp", "--no-wait"], api);
    expect(result).toMatchObject({ exit: EXIT_OK, out: "f7\n" });
    expect(result.err).toContain("novitora jobs wait f7");
  });
});

describe("novitora convert --url", () => {
  it("has the API fetch the file and saves the result under the API's name", async () => {
    const api = fakeApi(() => done("u1", "report.pdf"));
    const result = await cli(["convert", "--url", "https://example.com/files/report.docx?dl=1", "--to", "pdf"], api);
    expect(result).toMatchObject({ exit: EXIT_OK, out: `${join(dir, "report.pdf")}\n`, err: "" });
    expect(await readFile(join(dir, "report.pdf"), "utf8")).toBe("RESULT:u1");
    const call = api.calls[0];
    expect(call?.url.pathname).toBe("/v1/convert/docx/pdf");
    expect(call?.form?.get("fileUrl")).toBe("https://example.com/files/report.docx?dl=1");
    expect(call?.form?.has("file")).toBe(false);
  });

  it("converts files and addresses together, into --out, with --from for an address without an extension", async () => {
    await copyFile(SAMPLE, join(dir, "a.png"));
    const api = fakeApi((call) => (call.form?.has("fileUrl") ? done("u2", "download.webp") : done("f2", "a.webp")));
    const result = await cli(
      ["convert", "a.png", "--url", "https://example.com/download?id=7", "--from", "png", "--to", "webp", "-o", "out"],
      api,
    );
    expect(result.exit).toBe(EXIT_OK);
    expect(result.out.split("\n").filter(Boolean).sort()).toEqual([
      join(dir, "out", "a.webp"),
      join(dir, "out", "download.webp"),
    ]);
    expect(api.calls.filter((c) => c.url.pathname.startsWith("/v1/convert/png/webp"))).toHaveLength(2);
  });

  it("refuses an address it cannot read or name the format of, with exit 2 and nothing sent", async () => {
    const api = fakeApi(() => done("x", "x.pdf"));
    const notAddress = await cli(["convert", "--url", "bucket.example/report.docx?sig=topsecret", "--to", "pdf"], api);
    expect(notAddress.exit).toBe(EXIT_USAGE);
    expect(notAddress.err).toContain("is not an address");
    expect(notAddress.err).not.toContain("topsecret");
    const noFormat = await cli(["convert", "--url", "https://example.com/download", "--to", "pdf"], api);
    expect(noFormat.exit).toBe(EXIT_USAGE);
    expect(noFormat.err).toContain("pass --from");
    const nonHttps = await cli(["convert", "--url", "file:///etc/passwd", "--from", "txt", "--to", "pdf"], api);
    expect(nonHttps.exit).toBe(EXIT_USAGE);
    expect(nonHttps.err).toContain("https://");
    const nothing = await cli(["convert", "--to", "pdf"], api);
    expect(nothing.exit).toBe(EXIT_USAGE);
    expect(nothing.err).toContain("--url");
    expect(api.calls).toHaveLength(0);
  });

  it("redacts query strings and userinfo from --url in stderr and --json", async () => {
    const api = fakeApi(() => json({ statusCode: 400, reason: "URL_UNREACHABLE", message: "Unreachable." }, 400));
    const secretUrl = "https://user:secret@bucket.example/private/report.docx?X-Amz-Signature=topsecret";
    const result = await cli(["convert", "--url", secretUrl, "--to", "pdf", "--json"], api);
    expect(result.exit).toBe(EXIT_FAILED);
    expect(result.err).toContain("https://bucket.example/private/report.docx:");
    expect(result.err).not.toContain("topsecret");
    expect(result.err).not.toContain("user:secret");
    const parsed = JSON.parse(result.out);
    expect(parsed[0]?.input).toBe("https://bucket.example/private/report.docx");
  });

  it("never writes outside the folder when the API names the result with a path", async () => {
    const api = fakeApi(() => done("u3", "../../escape.pdf"));
    const result = await cli(["convert", "--url", "https://example.com/a.docx", "--to", "pdf"], api);
    expect(result).toMatchObject({ exit: EXIT_OK, out: `${join(dir, "escape.pdf")}\n` });
  });

  it("names the job when its result cannot be saved, so a completed result is not lost", async () => {
    let n = 0;
    const api = fakeApi(() => done(`u${++n}`, "download.pdf"));
    const urls = ["--url", "https://example.com/download?id=1", "--url", "https://example.com/download?id=2"];
    const clash = await cli(["convert", ...urls, "--from", "docx", "--to", "pdf"], api);
    expect(clash.exit).toBe(EXIT_FAILED);
    expect(clash.err).toMatch(/Another input already writes .*download\.pdf\. The result is job u\d/);
    expect(clash.err).toMatch(/novitora jobs wait u\d --out <file>/);
    const kept = await cli(
      ["convert", "--url", "https://example.com/download?id=3", "--from", "docx", "--to", "pdf"],
      api,
    );
    expect(kept.exit).toBe(EXIT_FAILED);
    expect(kept.err).toContain("exists; pass --overwrite to replace it. The result is job u3");
  });

  it("names the job when its result cannot be downloaded or written", async () => {
    const broken = fakeApi(() =>
      json({
        statusCode: 200,
        status: "completed",
        fileId: "u4",
        fileName: "a.pdf",
        downloadLink: "https://gone.test/u4",
      }),
    );
    const download = await cli(["convert", "--url", "https://example.com/a.docx", "--to", "pdf"], broken);
    expect(download.exit).toBe(EXIT_FAILED);
    expect(download.err).toContain("The result is job u4; save it with `novitora jobs wait u4 --out <file>`.");
    await mkdir(join(dir, "a.pdf"));
    const api = fakeApi(() => done("u5", "a.pdf"));
    const write = await cli(["convert", "--url", "https://example.com/a.docx", "--to", "pdf", "--overwrite"], api);
    expect(write.exit).toBe(EXIT_FAILED);
    expect(write.err).toContain("The result is job u5; save it with `novitora jobs wait u5 --out <file>`.");
  });

  it("names the job when waiting for it fails, but not when the job itself failed", async () => {
    const accepted = () => json({ statusCode: 202, status: "processing", fileId: "j1", statusUrl: "/v1/jobs/j1" }, 202);
    const lost = fakeApi(accepted, { "/v1/jobs/": () => json({ statusCode: 404, message: "Not found" }, 404) });
    const waiting = await cli(["convert", "--url", "https://example.com/a.docx", "--to", "pdf"], lost);
    expect(waiting.exit).toBe(EXIT_FAILED);
    expect(waiting.err).toContain("The result is job j1; save it with `novitora jobs wait j1 --out <file>`.");
    const failed = fakeApi(accepted, {
      "/v1/jobs/": () => json({ status: "failed", fileId: "j1", reason: "CORRUPT", message: "The file is damaged." }),
    });
    const broken = await cli(["convert", "--url", "https://example.com/a.docx", "--to", "pdf"], failed);
    expect(broken.exit).toBe(EXIT_FAILED);
    expect(broken.err).toContain("The file is damaged.");
    expect(broken.err).not.toContain("jobs wait");
  });

  it("reports a file the API could not fetch with its reason and exit 1", async () => {
    const api = fakeApi(() =>
      json(
        { statusCode: 400, error: "Bad Request", reason: "URL_UNREACHABLE", message: "We could not reach it." },
        400,
      ),
    );
    const result = await cli(["convert", "--url", "https://example.com/a.docx", "--to", "pdf"], api);
    expect(result.exit).toBe(EXIT_FAILED);
    expect(result.err).toContain("https://example.com/a.docx: 400 We could not reach it.");
  });
});

describe("the other commands", () => {
  it("lists formats without a key and filters them", async () => {
    const api = fakeApi(() => done("x", "x"), {
      "/v1/formats": () =>
        json({
          conversions: [
            { source: "png", target: "webp", options: ["resizeWidth"] },
            { source: "png", target: "jpg", options: [] },
            { source: "mp4", target: "gif", options: [] },
          ],
        }),
    });
    const result = await cli(["formats", "--from", "png"], api, {});
    expect(result).toMatchObject({ exit: EXIT_OK, out: "png -> webp  (options: resizeWidth)\npng -> jpg\n" });
    expect(api.calls[0]?.headers.get("x-api-key")).toBeNull();
  });

  it("signs a URL", async () => {
    const api = fakeApi(() => done("x", "x"), {
      "/v1/sign": () => json({ url: "https://api.test/v1/convert/png/webp?sig=s", method: "POST", expires: 1 }),
    });
    const result = await cli(["sign", "--from", "png", "--to", "webp", "--expires-in", "600"], api);
    expect(result.out).toBe("https://api.test/v1/convert/png/webp?sig=s\n");
    expect(api.calls[0]?.url.searchParams.get("expiresIn")).toBe("600");
  });

  it("waits for a job and saves it", async () => {
    await mkdir(join(dir, "out"));
    const api = fakeApi(() => done("x", "x"), {
      "/v1/jobs/f3": () =>
        json({ statusCode: 200, status: "completed", fileName: "r.pdf", downloadLink: "https://files.test/f3" }),
    });
    const result = await cli(["jobs", "wait", "f3", "-o", "out"], api);
    expect(result).toMatchObject({ exit: EXIT_OK, out: `${join(dir, "out/r.pdf")}\n` });
    expect(await readFile(join(dir, "out/r.pdf"), "utf8")).toBe("RESULT:f3");
  });

  it("saves under the API's bare file name, never a path it gives", async () => {
    const jobAnswering = (fileName: string) =>
      fakeApi(() => done("x", "x"), {
        "/v1/jobs/f5": () =>
          json({ statusCode: 200, status: "completed", fileName, downloadLink: "https://files.test/f5" }),
      });
    const up = await cli(["jobs", "wait", "f5", "-o", "out/"], jobAnswering("../escaped.pdf"));
    expect(up).toMatchObject({ exit: EXIT_OK, out: `${join(dir, "out/escaped.pdf")}\n` });
    await expect(readFile(join(dir, "escaped.pdf"))).rejects.toThrow();

    const absolute = await cli(["jobs", "wait", "f5"], jobAnswering(join(dir, "elsewhere", "abs.pdf")));
    expect(absolute).toMatchObject({ exit: EXIT_OK, out: `${join(dir, "abs.pdf")}\n` });
    await expect(readFile(join(dir, "elsewhere", "abs.pdf"))).rejects.toThrow();

    const parent = await cli(["jobs", "wait", "f5"], jobAnswering(".."));
    expect(parent.exit).not.toBe(EXIT_OK);
    expect(parent.err).toContain("--out");
  });

  it("maps API errors to exit 1 with the request id", async () => {
    const api = fakeApi(() => done("x", "x"), {
      "/v1/jobs/": () =>
        new Response(JSON.stringify({ statusCode: 401, message: "Invalid API key" }), {
          status: 401,
          headers: { "content-type": "application/json", "cf-ray": "ray-9" },
        }),
    });
    const result = await cli(["jobs", "get", "f1"], api);
    expect(result).toMatchObject({ exit: EXIT_FAILED, err: "novitora: 401 Invalid API key (request ray-9)\n" });
  });

  it("prints its version and rejects unknown commands", async () => {
    const api = fakeApi(() => done("x", "x"));
    expect(await cli(["--version"], api)).toMatchObject({ exit: EXIT_OK, out: `${VERSION}\n` });
    expect((await cli(["nonsense"], api)).exit).toBe(EXIT_USAGE);
    expect((await cli(["convert", "--help"], api)).exit).toBe(EXIT_OK);
  });
});

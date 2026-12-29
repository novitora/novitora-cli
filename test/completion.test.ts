// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT_OK, EXIT_USAGE, run } from "../src/index.js";
import { Api } from "./api.js";

let cache: string;
let api: Api;
beforeEach(async () => {
  cache = await mkdtemp(join(tmpdir(), "novitora-completion-"));
  api = new Api();
});
afterEach(() => {
  vi.restoreAllMocks();
  return rm(cache, { recursive: true, force: true });
});

const ask = async (args: string[], fetch: unknown = api.fetch) => {
  let out = "";
  const write = (text: string) => {
    out += text;
  };
  const exit = await run(args, {
    client: { fetch: fetch as typeof globalThis.fetch },
    io: { stdout: write, stderr: write },
    env: { NOVITORA_API_KEY: "nvt_live_eu_topsecret", NOVITORA_BASE_URL: "https://api.test", XDG_CACHE_HOME: cache },
  });
  return { exit, out };
};
/** What Tab offers behind these words. The last one is the word that is being written. */
const tab = async (words: string[], shell = "zsh") => {
  const { out } = await ask(["__complete", shell, "--", ...words]);
  const [kind, ...lines] = out.trimEnd().split("\n");
  return kind === "files" ? "files" : lines.map((line) => line.split("\t")[0]);
};

describe("completion", () => {
  it("knows commands, tools, options and formats", async () => {
    expect(await tab(["co"])).toEqual(["convert", "completion"]);
    expect(await tab(["jobs", ""])).toEqual(["list", "get", "wait", "cancel", "delete"]);
    expect(await tab(["completion", ""])).toEqual(["bash", "zsh", "fish", "powershell"]);
    expect(await tab(["run", "re"])).toEqual(["read-statement", "read-pages", "remove-background"]);
    expect(await tab(["tools", "split"])).toEqual(["split-pdf"]);
    expect(await tab(["run", "split-pdf", "a.pdf", "--ov"])).toEqual(["--overwrite"]);
    expect(await tab(["run", "split-pdf", "-O", "e"])).toEqual(["every="]);
    expect(await tab(["run", "split-pdf", "--option=e"])).toEqual(["--option=every="]);
    expect(await tab(["run", "add-subtitles", "--file", ""])).toEqual(["subtitles="]);
    expect(await tab(["jobs", "list", "--tool", "merge"])).toEqual(["merge-pdf"]);
    expect(await tab(["convert", "--from", "h"])).toEqual(["heic"]);
    expect(await tab(["convert", "-"])).toContain("--to");
    expect(await tab(["trigger", "job.f"])).toEqual(["job.failed"]);
    expect(await tab(["listen", "--events", "batch."])).toContain("batch.finished");
    expect(await tab(["listen", "--to", ""])).toEqual([]);
    expect(await tab(["--"], "powershell")).toContain("--version");
    expect(await tab(["completion", "bash", ""])).toEqual([]);
  });

  it("offers what the file on the line can become", async () => {
    expect(await tab(["convert", "a.DOCX", "--to", ""])).toEqual(["pdf", "txt"]);
    expect(await tab(["run", "convert", "a.heic", "-t", "p"])).toEqual(["png"]);
    expect(await tab(["convert", "-", "--from", ".webp", "--to", ""])).toEqual(["jpg", "webp"]);
    expect(await tab(["convert", "a.unknown", "--to", "d"])).toEqual(["docx"]);
  });

  it("leaves paths to the shell", async () => {
    for (const words of [
      ["convert", ""],
      ["run", "merge-pdf", "a"],
      ["convert", "a", "--out", "b"],
      ["convert", "--", "-"],
    ])
      expect({ words, found: await tab(words) }).toEqual({ words, found: "files" });
    expect(await tab(["run", "add-subtitles", "--file", "subtitles=f"])).toBe("files");
    expect(await tab(["jobs", "get", ""])).toEqual([]);
    const start = async (...words: string[]) => (await ask(["__complete", "zsh", "--", ...words])).out;
    expect(await start("convert", "a=b/c")).toBe("files\n\n");
    expect(await start("convert", "a.docx", "--out", "a=b/c")).toBe("files\n\n");
    expect(await start("convert", "a.docx", "--out=a=b/c")).toBe("files\n--out=\n");
    expect(await start("run", "add-subtitles", "--file=subtitles=a=b")).toBe("files\n--file=subtitles=\n");
    expect(await start("run", "add-subtitles", "-F", "subtitles=a=b")).toBe("files\nsubtitles=\n");
  });

  it("speaks with bash, which parts words at =, and with PowerShell, which drops empty ones", async () => {
    expect(await tab(["convert", "--to", "=", "p"], "bash")).toEqual(["pdf", "png"]);
    expect(await tab(["convert", "a.docx", "--to", "="], "bash")).toEqual(["pdf", "txt"]);
    expect(await tab(["run", "split-pdf", "-O", "every", "=", "6", "--ea"], "bash")).toEqual(["--each"]);
    expect(await tab(["jobs", " "], "powershell")).toHaveLength(5);
  });

  it("asks once a day and without the key, and offers the old names when nothing answers", async () => {
    await tab(["run", ""]);
    await tab(["run", ""]);
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]?.headers.has("authorization")).toBe(false);
    const [name] = await readdir(join(cache, "novitora"));
    const path = join(cache, "novitora", String(name));
    const yesterday = new Date(Date.now() - 25 * 3_600_000);
    await utimes(path, yesterday, yesterday);
    const down = async () => {
      throw new Error("no network");
    };
    expect((await ask(["__complete", "zsh", "--", "run", "merge"], down)).out).toBe(
      "words\nmerge-pdf\tAbout merge-pdf\n",
    );
    await tab(["run", ""]);
    expect(api.requests).toHaveLength(2);
    await writeFile(path, "{ half");
    expect(await tab(["run", "merge"])).toEqual(["merge-pdf"]);
  });

  it("does not wait for a list that never ends", async () => {
    const { timeout } = AbortSignal;
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout.call(AbortSignal, 50));
    const endless = async (_: string, { signal }: RequestInit) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      signal?.throwIfAborted();
      return Response.json({ data: [{ name: "a", title: "a" }], next_cursor: "again" });
    };
    expect((await ask(["__complete", "zsh", "--", "run", ""], endless)).out).toBe("words\n");
  });

  it("says nothing when it knows nothing, and lets no name steer the terminal", async () => {
    const down = async () => new Response("<h1>Sign in</h1>");
    expect(await ask(["__complete", "zsh", "--", "run", ""], down)).toEqual({ exit: EXIT_OK, out: "words\n" });
    const evil = async () =>
      Response.json({
        data: [
          { name: "$(id)", title: "x" },
          { name: "good", title: "a\u001b[2J`id`\tb" },
        ],
        next_cursor: null,
      });
    await rm(cache, { recursive: true, force: true });
    const { out } = await ask(["__complete", "zsh", "--", "run", ""], evil);
    expect(out).toBe("words\ngood\ta [2J id  b\n");
  });

  it("prints a script for each shell, and asks nobody for it", async () => {
    for (const shell of ["bash", "zsh", "fish", "powershell"]) {
      const { exit, out } = await ask(["completion", shell]);
      expect({ shell, exit }).toEqual({ shell, exit: EXIT_OK });
      expect(out).toMatch(new RegExp(`novitora __complete ${shell} '?--'? `));
      expect(out).toContain(`novitora completion ${shell}`);
    }
    expect((await ask(["completion", "tcsh"])).exit).toBe(EXIT_USAGE);
    expect((await ask(["--help"])).out).not.toContain("__complete");
    expect(api.requests).toEqual([]);
  });
});

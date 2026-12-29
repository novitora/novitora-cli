// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { execFile, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyWebhook } from "@novitora/sdk/node";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Runs the built command line as a user would. It needs NOVITORA_API_KEY; a test key is enough and costs nothing,
// because every file here is one of the public samples. NOVITORA_BASE_URL points it at another address.
const PROGRAM = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const sample = (name: string) => `https://novitora.com/samples/${name}`;
let dir: string;
beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "novitora-cli-live-")));
  const response = await fetch(process.env.NOVITORA_SAMPLE_PDF ?? sample("offer.pdf"));
  await writeFile(join(dir, "offer.pdf"), new Uint8Array(await response.arrayBuffer()));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const cli = (line: string, env: Record<string, string> = {}) =>
  new Promise<{ exit: unknown; out: string; err: string }>((resolve) =>
    execFile(
      process.execPath,
      [PROGRAM, ...line.split(" ")],
      { cwd: dir, env: { ...process.env, ...env } },
      (error, out, err) => resolve({ exit: error ? error.code : 0, out, err }),
    ),
  );

describe.concurrent("live", () => {
  it("converts a link and saves the result", async () => {
    const { exit, out } = await cli(`convert ${sample("invoice.docx")} --to pdf`);
    expect({ exit, out }).toEqual({ exit: 0, out: `${join(dir, "invoice.pdf")}\n` });
    expect((await readFile(join(dir, "invoice.pdf"))).subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("goes on after it was stopped in the middle of a folder, and makes no job twice", async () => {
    // Equal files with different names are different work.
    const names = [1, 2, 3, 4].map((at) => `${crypto.randomUUID()}-${at}.pdf`);
    await mkdir(join(dir, "in"));
    for (const name of names) await copyFile(join(dir, "offer.pdf"), join(dir, "in", name));
    const line = "run compress-pdf in --out out";
    const first = spawn(process.execPath, [PROGRAM, ...line.split(" "), "--concurrency", "2"], { cwd: dir });
    first.stdout.once("data", () => first.kill("SIGINT"));
    expect(await new Promise((resolve) => first.once("exit", resolve))).toBe(130);
    expect((await readdir(join(dir, "out"))).length).toBeLessThan(4);
    const second = await cli(line);
    expect({ exit: second.exit, files: second.out.trim().split("\n").length }).toEqual({ exit: 0, files: 4 });
    expect((await readdir(join(dir, "out"))).sort()).toEqual([...names].sort());
    const jobs = JSON.parse((await cli("jobs list --tool compress-pdf --limit 100 --json")).out);
    const made = jobs.flatMap((job: { inputs: { name: string }[] }) => job.inputs.map((one) => one.name));
    expect(made.filter((name: string) => names.includes(name)).sort()).toEqual([...names].sort());
  });

  it("prints what a tool finds out", async () => {
    // The same work would give the job of the last run, and somebody can have deleted that.
    expect(JSON.parse((await cli("run file-info offer.pdf --again")).out)).toMatchObject({ format: "pdf" });
  });

  it("hands the end of a job to a program on this computer", async () => {
    const heard: { type: string; data: { id: string } }[] = [];
    const program = createServer(async (request, response) => {
      const body = Buffer.concat(await request.toArray());
      const { secret } = JSON.parse(await readFile(join(dir, "novitora", "webhook.json"), "utf8"));
      heard.push((await verifyWebhook(body, request.headers, { secret })) as never);
      response.end();
    });
    await new Promise<void>((resolve) => program.listen(0, "127.0.0.1", resolve));
    const to = `localhost:${(program.address() as AddressInfo).port}`;
    const env = { ...process.env, XDG_CONFIG_HOME: dir };
    const listening = spawn(process.execPath, [PROGRAM, "listen", "--to", to], { env });
    await new Promise<void>((resolve) =>
      listening.stderr.on("data", (text) => String(text).includes("Waits for events") && resolve()),
    );
    const id = (await cli(`convert ${sample("offer.pdf")} --to png --no-wait`)).out.trim();
    await vi.waitFor(() => expect(heard.map((one) => one.data.id)).toContain(id), { timeout: 45_000, interval: 200 });
    listening.kill("SIGINT");
    expect(await new Promise((resolve) => listening.once("exit", resolve))).toBe(130);
    program.close();
  });

  it("lists tools and formats without a key", async () => {
    const env = { NOVITORA_API_KEY: "" };
    expect((await cli("formats --from png --to webp", env)).out).toBe("png -> webp\n");
    expect((await cli("tools merge-pdf", env)).out).toContain("files  (up to 50 files: pdf)");
  });

  it("tells a wrong option before anything is sent, and a wrong key by its exit code", async () => {
    expect(await cli("run compress-pdf offer.pdf --option levl=1")).toMatchObject({ exit: 2, out: "" });
    const env = { NOVITORA_API_KEY: "nvt_live_eu_wrong" };
    expect(await cli("run compress-pdf offer.pdf", env)).toMatchObject({ exit: 3, out: "" });
  });
});

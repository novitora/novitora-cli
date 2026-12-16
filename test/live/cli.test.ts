// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// Runs the built CLI against the production API, as a user would. Needs NOVITORA_API_KEY; run with
// `npm run test:live`, which builds first.
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const cli = new URL("../../dist/cli.js", import.meta.url).pathname;
const fixture = new URL("../fixtures/sample.png", import.meta.url).pathname;
const exec = promisify(execFile);

describe.runIf(process.env.NOVITORA_API_KEY)("the novitora command on production", () => {
  it("converts sample.png to WebP next to the input", async () => {
    const dir = await mkdtemp(join(tmpdir(), "novitora-cli-live-"));
    try {
      await copyFile(fixture, join(dir, "sample.png"));
      const { stdout } = await exec(process.execPath, [cli, "convert", "sample.png", "--to", "webp"], { cwd: dir });
      expect(stdout.trim()).toBe(join(dir, "sample.webp"));
      const bytes = await readFile(join(dir, "sample.webp"));
      expect(bytes.subarray(0, 4).toString("latin1")).toBe("RIFF");
      expect(bytes.subarray(8, 12).toString("latin1")).toBe("WEBP");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("lists formats without a key", async () => {
    const { stdout } = await exec(process.execPath, [cli, "formats", "--from", "png", "--to", "webp"], {
      env: { ...process.env, NOVITORA_API_KEY: "" },
    });
    expect(stdout).toContain("png -> webp");
  });

  it("names a wrong key and exits 1", async () => {
    const failed = exec(process.execPath, [cli, "convert", fixture, "--to", "webp", "--out", tmpdir()], {
      env: { ...process.env, NOVITORA_API_KEY: "ak_not_a_real_key" },
    });
    await expect(failed).rejects.toMatchObject({ code: 1 });
  });
});

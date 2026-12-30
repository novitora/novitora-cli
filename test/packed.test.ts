// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { updateOf } from "../src/packed.js";

it("names the update that fits how the program came here", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "novitora-packed-")));
  try {
    const kept = join(dir, "Cellar", "novitora", "1.2.0", "bin");
    await mkdir(kept, { recursive: true });
    await writeFile(join(kept, "novitora"), "");
    expect(updateOf(join(kept, "novitora"), {})).toBe("Install it with: brew upgrade novitora/tap/novitora");
    // Links need a special right on Windows, where there is no Homebrew.
    if (process.platform !== "win32") {
      await symlink(join(kept, "novitora"), join(dir, "novitora"));
      expect(updateOf(join(dir, "novitora"), {})).toBe("Install it with: brew upgrade novitora/tap/novitora");
    }
    expect(updateOf(join(dir, "gone"), {})).toMatch(/releases\/latest$/);
    expect(updateOf("/novitora", { NOVITORA_IMAGE: "ghcr.io/novitora/novitora" })).toBe(
      "Install it with: docker pull ghcr.io/novitora/novitora",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

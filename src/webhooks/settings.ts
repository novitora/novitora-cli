// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { UsageError } from "../inputs.js";

/** What `listen` and `trigger` remember on this computer. */
export interface Settings {
  /** Signs the events that are made here. It has nothing to do with the secrets of real webhooks. */
  secret: string;
  /** Where the last `listen` handed its events. */
  to?: string;
}

type Env = Record<string, string | undefined>;

const pathIn = (env: Env): string => {
  const windows = process.platform === "win32" ? env.APPDATA : undefined;
  return join(env.XDG_CONFIG_HOME || windows || join(homedir(), ".config"), "novitora", "webhook.json");
};

const read = async (path: string): Promise<Settings | undefined> => {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const { secret, to } = JSON.parse(text) as Partial<Settings>;
    if (typeof secret === "string" && /^whsec_[A-Za-z0-9+/]{43}=$/.test(secret))
      return { secret, ...(typeof to === "string" ? { to } : {}) };
  } catch {
    // Said below.
  }
  throw new UsageError(`${path} holds no secret any more. Delete it, and a new secret is made.`);
};

/** Puts the settings in their place whole, for this user alone. `isFirst` never replaces what is there. */
const write = async (path: string, settings: Settings, isFirst: boolean): Promise<void> => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const part = `${path}.${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(part, `${JSON.stringify(settings, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    if (!isFirst) return await rename(part, path);
    await link(part, path).catch((error: NodeJS.ErrnoException) => {
      // Two started at the same moment, and the other was first. Some disks know no links.
      if (error.code !== "EEXIST") return rename(part, path);
    });
  } finally {
    await rm(part, { force: true });
  }
};

/**
 * The secret of this computer, made when there is none yet, and the address of the last `listen`. With `to` that one is
 * remembered from now on.
 */
export const settingsOf = async (env: Env, to?: string): Promise<Settings & { isNew: boolean }> => {
  const path = pathIn(env);
  try {
    const known = await read(path);
    if (!known) await write(path, { secret: `whsec_${randomBytes(32).toString("base64")}` }, true);
    const settings = known ?? ((await read(path)) as Settings);
    if (to !== undefined && settings.to !== to) {
      settings.to = to;
      await write(path, settings, false);
    }
    return { ...settings, isNew: !known };
  } catch (error) {
    if (error instanceof UsageError) throw error;
    const { code } = error as NodeJS.ErrnoException;
    throw new UsageError(
      `The secret for this computer cannot be kept in ${path} (${code}). XDG_CONFIG_HOME names another folder.`,
    );
  }
};

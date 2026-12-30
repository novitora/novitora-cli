// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../inputs.js";
import { SignInError } from "./errors.js";
import { type Keychain, NoAnswerError } from "./keychain.js";
import { withLock, withPatience } from "./lock.js";

// One file for each profile. What is secret in it is locked with a key of its own, which lies in the system's keychain.
// So a file alone opens nothing, wherever a backup takes it, and a sign-in that is renewed changes only the file: a
// keychain that is locked at that moment cannot lose it. Without a keychain the secrets stand in the file as they are.

/** What `novitora login` got from the sign-in server. */
export interface AppSecrets {
  kind: "app";
  accessToken: string;
  refreshToken: string;
  /** The server that gave them. They are sent to no other one, but for the access token to the API. */
  issuer: string;
  /** When to get a new access token, and when this one ends at the latest, in milliseconds. */
  renewAt: number;
  endsAt: number;
  /** Mixed into the names of jobs in place of the API key, because the tokens change. */
  workSecret: string;
}
export interface KeySecrets {
  kind: "key";
  apiKey: string;
}
export type Secrets = AppSecrets | KeySecrets;

export interface Profile {
  name: string;
  /** The address of the API that it is for. It is sent nowhere else. */
  api: string;
  account: { id: string; name: string };
  /** Where the key to the secrets lies. */
  kept: "keychain" | "file";
  secrets: Secrets;
}

interface Stored extends Omit<Profile, "name" | "secrets"> {
  version: 1;
  /** Names the entry in the keychain. A new one each time, so a new sign-in never spoils the old one half way. */
  id: string;
  kind: Secrets["kind"];
  /** With a keychain: what is secret, locked. */
  sealed?: string;
  secrets?: Secrets;
  /** Earlier entries that the keychain may still have: it was away when they had to go. */
  old?: string[];
}

type Env = Record<string, string | undefined>;

export const folderOf = (env: Env): string => {
  if (process.platform === "win32") return join(env.APPDATA || join(homedir(), "AppData", "Roaming"), "novitora");
  const home = env.HOME || homedir();
  // Only a whole path counts, says the standard that this variable comes from.
  return join(env.XDG_CONFIG_HOME?.startsWith("/") ? env.XDG_CONFIG_HOME : join(home, ".config"), "novitora");
};

export const DEFAULT_PROFILE = "default";
/** What a command needs behind it to mean this profile. */
export const profileFlag = (name: string | null): string =>
  name === null || name === DEFAULT_PROFILE ? "" : ` --profile ${name}`;
/** It becomes the name of a file. */
export const checkProfileName = (name: string): string => {
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name))
    throw new UsageError(
      "The name of a profile has 1 to 40 characters: small letters, digits, - and _, with a letter or digit first.",
    );
  return name;
};

const seal = (key: Buffer, id: string, secrets: Secrets): string => {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from(id));
  const locked = Buffer.concat([cipher.update(JSON.stringify(secrets), "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), locked]).toString("base64");
};
const unseal = (key: Buffer, id: string, sealed: string): Secrets => {
  const all = Buffer.from(sealed, "base64");
  const open = createDecipheriv("aes-256-gcm", key, all.subarray(0, 12), { authTagLength: 16 });
  open.setAAD(Buffer.from(id)).setAuthTag(all.subarray(12, 28));
  return JSON.parse(Buffer.concat([open.update(all.subarray(28)), open.final()]).toString("utf8")) as Secrets;
};

export class ProfileStore {
  readonly folder: string;
  private readonly profiles: string;
  /** Asked for once in a run: each time is a program of its own. */
  private readonly keys = new Map<string, Promise<Buffer>>();

  constructor(
    env: Env,
    private readonly keychain: Keychain,
  ) {
    this.folder = folderOf(env);
    this.profiles = join(this.folder, "profiles");
  }

  pathOf(name: string): string {
    return join(this.profiles, `${checkProfileName(name)}.json`);
  }

  async names(): Promise<string[]> {
    const files = await readdir(this.profiles).catch(() => []);
    return files.flatMap((one) => /^([a-z0-9][a-z0-9_-]*)\.json$/.exec(one)?.[1] ?? []).sort();
  }

  /** Does `work` while no other command changes this profile. */
  async alone<T>(name: string, work: () => Promise<T>): Promise<T> {
    await mkdir(this.profiles, { recursive: true, mode: 0o700 });
    return withLock(join(this.profiles, `${name}.lock`), work);
  }

  private async stored(name: string): Promise<Stored | undefined> {
    const path = this.pathOf(name);
    let text: string;
    try {
      text = await withPatience(() => readFile(path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    let found: Stored | undefined;
    try {
      found = JSON.parse(text) as Stored;
    } catch {
      // Said below.
    }
    if (found?.version !== 1 || !(found.sealed ?? found.secrets))
      throw new SignInError(
        `${path} cannot be read by this version of the command. Sign in again with: novitora login${profileFlag(name)}`,
        "sign_in_ended",
      );
    return found;
  }

  private keyOf(name: string, id: string, ask: "get" | "check" = "get"): Promise<Buffer> {
    const load = async () => {
      const again = `sign in again with: novitora login${profileFlag(name)} --no-keychain. A script takes its key from NOVITORA_API_KEY.`;
      let key: string | null;
      try {
        key = await this.keychain(ask, id);
      } catch (error) {
        const message = `The keychain did not give the key to your sign-in: ${(error as Error).message}. Unlock it, or ${again}`;
        throw new SignInError(message, "keychain_unavailable");
      }
      if (key) return Buffer.from(key, "base64");
      throw new SignInError(`The key to your sign-in is no longer in the keychain: ${again}`, "keychain_unavailable");
    };
    const known = this.keys.get(id) ?? load();
    this.keys.set(id, known);
    return known;
  }

  async read(name: string, ask: "get" | "check" = "get"): Promise<Profile | undefined> {
    const found = await this.stored(name);
    if (!found) return undefined;
    const { api, account, kept, id, sealed } = found;
    let { secrets } = found;
    if (sealed) {
      const key = await this.keyOf(name, id, ask);
      try {
        secrets = unseal(key, id, sealed);
      } catch {
        throw new SignInError(
          `${this.pathOf(name)} does not fit the key in the keychain. Sign in again with: novitora login${profileFlag(name)}`,
          "sign_in_ended",
        );
      }
    }
    return { name, api, account, kept, secrets: secrets as Secrets };
  }

  /** What is kept there, or undefined when nothing is. This asks no keychain. One that cannot be read may be a sign-in. */
  async kindOf(name: string): Promise<Secrets["kind"] | undefined> {
    return this.stored(name).then(
      (found) => found?.kind,
      () => "app",
    );
  }

  /** Whole or not at all: a file that breaks off would lose the sign-in. */
  private async write(name: string, stored: Stored): Promise<void> {
    const path = this.pathOf(name);
    const fresh = `${path}.${randomUUID()}.new`;
    try {
      const file = await open(fresh, "wx", 0o600);
      try {
        await file.writeFile(`${JSON.stringify(stored, null, 2)}\n`);
        await file.sync();
      } finally {
        await file.close();
      }
      await withPatience(() => rename(fresh, path));
    } finally {
      await rm(fresh, { force: true });
    }
  }

  /** Keeps a new sign-in in the place of an older one, and says why when no keychain took its key. */
  async add(profile: Omit<Profile, "kept">, useKeychain: boolean): Promise<{ kept: Profile["kept"]; reason?: string }> {
    const { name, api, account, secrets } = profile;
    const before = await this.stored(name).catch(() => undefined);
    const id = `${name}-${randomUUID()}`;
    const key = randomBytes(32);
    let reason: string | undefined;
    let isIn = false;
    if (useKeychain) {
      const text = key.toString("base64");
      try {
        await this.keychain("set", id, text);
        isIn = true;
        if ((await this.keychain("check", id)) !== text) reason = "it did not keep what it was given";
      } catch (error) {
        reason = (error as Error).message;
        isIn ||= error instanceof NoAnswerError;
      }
    }
    // One that has just failed is not asked again: each time could take as long. The next login or logout does it.
    const works = reason === undefined;
    const old = [
      ...(works ? await this.forget(before?.old ?? []) : (before?.old ?? [])),
      ...(before?.sealed ? [before.id] : []),
      ...(isIn && !works ? [id] : []),
    ];
    const kept: Profile["kept"] = useKeychain && works ? "keychain" : "file";
    const base = {
      version: 1 as const,
      id,
      kind: secrets.kind,
      api,
      account,
      kept,
      ...(old.length > 0 ? { old } : {}),
    };
    try {
      await this.write(name, kept === "keychain" ? { ...base, sealed: seal(key, id, secrets) } : { ...base, secrets });
    } catch (error) {
      if (isIn) await this.keychain("delete", id).catch(() => {});
      throw error;
    }
    if (works) await this.forget(old);
    return { kept, ...(reason === undefined ? {} : { reason }) };
  }

  /** Changes the secrets of a profile that is there. Called only under `alone`. */
  async renew(name: string, secrets: Secrets): Promise<void> {
    const found = await this.stored(name);
    if (!found) throw new SignInError("You signed out in the meantime.", "sign_in_ended");
    const { sealed, secrets: _, ...rest } = found;
    await this.write(
      name,
      sealed ? { ...rest, sealed: seal(await this.keyOf(name, found.id), found.id, secrets) } : { ...rest, secrets },
    );
  }

  /** Deletes a profile. False when its key could not be taken out of the keychain; alone it opens nothing. */
  async remove(name: string): Promise<boolean> {
    const found = await this.stored(name).catch(() => undefined);
    await withPatience(() => rm(this.pathOf(name), { force: true }));
    const left = await this.forget([...(found?.old ?? []), ...(found?.sealed ? [found.id] : [])]);
    return left.length === 0;
  }

  /** Deletes entries of the keychain, and gives those that it did not let go. */
  private async forget(ids: string[]): Promise<string[]> {
    const ends = await Promise.allSettled(ids.map((id) => this.keychain("delete", id)));
    return ids.filter((_, at) => ends[at]?.status === "rejected");
  }

  /** Takes the folders away when nothing is in them any more. */
  async tidy(): Promise<void> {
    for (const folder of [this.profiles, this.folder]) await rmdir(folder).catch(() => {});
  }
}

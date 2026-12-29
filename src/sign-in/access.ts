// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { UsageError } from "../inputs.js";
import { SignInError } from "./errors.js";
import { type Send, SignInServer } from "./server.js";
import {
  type AppSecrets,
  DEFAULT_PROFILE,
  type Profile,
  type ProfileStore,
  profileFlag,
  type Secrets,
} from "./store.js";

/** Where people change what an app may spend, and disconnect it. */
export const KEYS_PAGE = "https://novitora.com/account/api-keys";
export const DEFAULT_API = "https://api.novitora.com";
/** While the sign-in server is away and the token still good, it is asked again only after this long. */
const AWAY_MS = 30_000;

/** Which key counts, and where it comes from. The key itself stands in no message. */
export interface Access {
  /** The variable, or a profile that `novitora login` made. */
  from: "NOVITORA_API_KEY" | "profile";
  profile: string | null;
  kept: Profile["kept"] | null;
  kind: Secrets["kind"];
  /** What the library sends. A sign-in is renewed when its time comes, also in the middle of a long run. */
  apiKey: string | (() => Promise<string>);
  /** What names a piece of work, so that nobody pays twice: it stays the same when a sign-in is renewed. */
  workSecret: string;
}

/** The address that the library will use, written in one way. */
export const apiOf = (env: Record<string, string | undefined>): string =>
  (env.NOVITORA_BASE_URL || DEFAULT_API)
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "")
    .replace(/^http:(?=\/\/([^/]+\.)?novitora\.com([:/]|$))/i, "https:");

/** Gives an access token that is still good, and gets a new one in time. */
const tokensOf = (store: ProfileStore, profile: Profile, first: AppSecrets, send?: Send): (() => Promise<string>) => {
  let now = first;
  let awayUntil = 0;
  let running: Promise<void> | undefined;
  const reread = async (): Promise<AppSecrets> => {
    const found = await store.read(profile.name);
    if (found?.secrets.kind !== "app") throw new SignInError("You signed out in the meantime.", "sign_in_ended");
    // Its files and its credits are not those that this run began with, and a token goes only to its own address.
    if (found.account.id !== profile.account.id || found.api !== profile.api)
      throw new SignInError(
        `Somebody signed in to another account as ${profile.name} in the meantime.`,
        "sign_in_ended",
      );
    return found.secrets;
  };
  /** Each renewal ends the token before it. So one command does it, and the others take what it wrote down. */
  const renew = () =>
    store.alone(profile.name, async () => {
      now = await reread();
      if (Date.now() < now.renewAt) return;
      const server = await SignInServer.of(profile.api, send, now.issuer);
      const fresh = { ...now, ...(await server.renew(now.refreshToken)) };
      // From here on the old one is worth nothing, so nothing may come between. This run goes on with the new one.
      now = fresh;
      await store.renew(profile.name, fresh);
    });
  return async () => {
    if (Date.now() >= now.renewAt && (Date.now() >= awayUntil || Date.now() >= now.endsAt)) {
      running ??= renew().finally(() => {
        running = undefined;
      });
      try {
        await running;
      } catch (error) {
        // The sign-in server is away, and the token is still good for a while.
        const isAway = error instanceof SignInError && error.code === "sign_in_unreachable";
        if (!isAway || Date.now() >= now.endsAt) throw error;
        awayUntil = Date.now() + AWAY_MS;
      }
    }
    return now.accessToken;
  };
};

/**
 * The key for this run: the variable first, then the profile that was named, then the one of a plain `novitora login`.
 * Undefined when there is none and none was named.
 */
export const accessOf = async (
  env: Record<string, string | undefined>,
  named: string | undefined,
  store: ProfileStore,
  send?: Send,
): Promise<Access | undefined> => {
  const given = env.NOVITORA_API_KEY?.trim();
  if (given) {
    const from = "NOVITORA_API_KEY" as const;
    return { from, profile: null, kept: null, kind: "key", apiKey: given, workSecret: given };
  }
  const asked = named ?? (env.NOVITORA_PROFILE?.trim() || undefined);
  const name = asked ?? DEFAULT_PROFILE;
  const profile = await store.read(name);
  if (!profile) {
    if (asked === undefined) return undefined;
    throw new UsageError(
      `There is no profile ${name}. Sign in with: novitora login --profile ${name}${await others(store)}`,
    );
  }
  const api = apiOf(env);
  if (profile.api !== api)
    throw new UsageError(
      `The profile ${name} is for ${profile.api}, and NOVITORA_BASE_URL names another address. Its key goes nowhere else.`,
    );
  const { secrets, kept } = profile;
  const base = { from: "profile" as const, profile: name, kept };
  if (secrets.kind === "key") return { ...base, kind: "key", apiKey: secrets.apiKey, workSecret: secrets.apiKey };
  return { ...base, kind: "app", apiKey: tokensOf(store, profile, secrets, send), workSecret: secrets.workSecret };
};

/** The profiles that are there, for a message. */
export const others = async (store: ProfileStore): Promise<string> => {
  const names = await store.names();
  return names.length > 0 ? `. There ${names.length === 1 ? "is" : "are"}: ${names.join(", ")}` : "";
};

/** What helps with an error that has to do with the key, or undefined. */
export const hintFor = (access: Access | undefined, error: unknown): string | undefined => {
  const { code, status } = error as { code?: unknown; status?: unknown };
  if (access?.kind !== "app") return undefined;
  if (code === "spending_cap_reached")
    return `An administrator of the team changes what this command may spend at ${KEYS_PAGE}`;
  if (status === 401 || code === "sign_in_ended")
    return `Sign in again with: novitora login${profileFlag(access.profile)}`;
  return undefined;
};

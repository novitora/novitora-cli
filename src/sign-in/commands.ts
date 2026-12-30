// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { randomBytes } from "node:crypto";
import type { Novitora } from "@novitora/sdk/node";
import type { Command } from "commander";
import { jsonOf, oneLine, plain, UsageError } from "../inputs.js";
import { EXIT_FAILED, type Io, say } from "../run.js";
import { type Access, apiOf, KEYS_PAGE, others } from "./access.js";
import { type Around, openPage, signInWithBrowser } from "./browser.js";
import type { Keychain } from "./keychain.js";
import { type Send, SignInServer } from "./server.js";
import { checkProfileName, DEFAULT_PROFILE, type ProfileStore, profileFlag, type Secrets } from "./store.js";

/** What signing in needs from outside. A test gives its own. */
export interface SignInOptions {
  keychain?: Keychain;
  send?: Send;
  open?: (address: string) => void;
  lines?: Around["lines"];
  /** Milliseconds to wait for the browser. */
  patience?: number;
}

export interface SignInContext {
  io: Io;
  env: Record<string, string | undefined>;
  signal: AbortSignal;
  store: ProfileStore;
  options: SignInOptions;
  /** The profile that was named with `--profile`. */
  named: () => string | undefined;
  clientFor: (apiKey: string | (() => Promise<string>) | null) => Novitora;
  done: (code: number) => void;
}

type Account = Awaited<ReturnType<Novitora["account"]["get"]>>;
type Cap = Account["caller"]["caps"][number];

const number = (value: number): string => value.toLocaleString("en-US");
const OWNERS: Record<string, string> = { app: "this command", key: "this key", person: "you", team: "the team" };
const capText = ({ of, period, credits, spent, resets_at }: Cap): string =>
  `${number(Math.max(credits - spent, 0))} of ${number(credits)} credits a ${period} left for ${OWNERS[of] ?? of}, until ${resets_at.slice(0, 10)}`;

const nameFor = ({ named, env }: SignInContext): string =>
  checkProfileName(named() ?? (env.NOVITORA_PROFILE?.trim() || DEFAULT_PROFILE));

const login = async (flags: { keyStdin?: boolean; keychain: boolean }, context: SignInContext): Promise<void> => {
  const { io, env, signal, store, options, clientFor } = context;
  const tell = (text: string) => say(io, text);
  const name = nameFor(context);
  let secrets: Secrets | undefined;
  // First of all, because it refuses an address that cannot be right.
  clientFor(null);
  const api = apiOf(env);

  let end: (() => Promise<void>) | undefined;
  if (flags.keyStdin) {
    // A typed key would stand on the screen for everybody to read.
    const apiKey = io.isTerminal.stdin ? "" : (await io.stdin()).trim();
    if (!apiKey) throw new UsageError("No key comes through a pipe. Use: … | novitora login --key-stdin");
    secrets = { kind: "key", apiKey };
  } else {
    if (env.CI && env.CI !== "false")
      throw new UsageError(
        "Nobody can answer in a browser here. In a pipeline set NOVITORA_API_KEY, or use --key-stdin.",
      );
    const server = await SignInServer.of(api, options.send, undefined, signal);
    const tokens = await signInWithBrowser(server, {
      env,
      signal,
      tell,
      show: (address) => io.stderr(`\n${address}\n\n`),
      open: options.open ?? openPage,
      lines: options.lines ?? io.lines ?? async function* () {},
      ...(options.patience === undefined ? {} : { patience: options.patience }),
    });
    secrets = { kind: "app", ...tokens, issuer: server.issuer, workSecret: randomBytes(32).toString("base64url") };
    end = () => server.end(tokens.refreshToken);
  }

  let account: Account;
  try {
    // Is it good? And whose is it? That is what the person wants to read.
    account = await clientFor(secrets.kind === "app" ? secrets.accessToken : secrets.apiKey).account.get({ signal });
    const about = { id: account.id, name: account.name };
    const { kept, reason } = await store.alone(name, async () => {
      const before = await store.read(name, "check").catch(() => undefined);
      // The same names for the same work as before, so that a run from before goes on and nothing is paid again.
      if (secrets.kind === "app" && before?.secrets.kind === "app" && before.account.id === account.id)
        secrets.workSecret = before.secrets.workSecret;
      const added = await store.add({ name, api, account: about, secrets }, flags.keychain);
      if (before?.secrets.kind === "app") {
        const { refreshToken, issuer } = before.secrets;
        // The one before is of no use any more. That it ends is good to have, no more.
        await SignInServer.of(before.api, options.send, issuer)
          .then((server) => server.end(refreshToken))
          .catch(() => {});
      }
      return added;
    });
    const what =
      secrets.kind === "key"
        ? `The key${account.name ? ` of ${account.name}` : ""} is kept`
        : `Signed in to ${account.name}`;
    const where =
      kept === "keychain" ? "in the keychain of this computer" : `in ${store.pathOf(name)}, which only you can read`;
    tell(secrets.kind === "key" ? `${what} ${where}.` : `${what}. The sign-in is kept ${where}.`);
    if (reason !== undefined) tell(`No keychain took it: ${reason}.`);
  } catch (error) {
    // Nothing is kept, so nothing may stay open either.
    await end?.().catch(() => {});
    throw error;
  }
  const cap = account.caller.caps.find(({ of }) => of === "app");
  if (cap)
    tell(
      `This command may spend ${number(cap.credits)} credits a ${cap.period} for you. An administrator of the team changes that at ${KEYS_PAGE}`,
    );
  if (env.NOVITORA_API_KEY?.trim())
    tell("NOVITORA_API_KEY is set here and comes first. Unset it to use what you signed in with.");
  else if (name !== DEFAULT_PROFILE && env.NOVITORA_PROFILE?.trim() !== name)
    tell(`Use it with${profileFlag(name)}, or set NOVITORA_PROFILE=${name}.`);
};

const logout = async (context: SignInContext): Promise<void> => {
  const { io, env, store, options, done } = context;
  const tell = (text: string) => say(io, text);
  const name = nameFor(context);
  const seen = await store.kindOf(name);
  if (seen === undefined) {
    await store.tidy();
    throw new UsageError(`Nobody is signed in${name === DEFAULT_PROFILE ? "" : ` as ${name}`}${await others(store)}.`);
  }
  let trouble: string | undefined;
  const kind = await store.alone(name, async () => {
    // Read only now: another command may just have renewed or replaced it, and only the newest can be ended.
    const kind = await store.kindOf(name);
    try {
      const profile = kind === "app" ? await store.read(name) : undefined;
      if (profile?.secrets.kind === "app") {
        const { refreshToken, issuer } = profile.secrets;
        await (await SignInServer.of(profile.api, options.send, issuer)).end(refreshToken);
      }
    } catch (error) {
      trouble = (error as Error).message;
    }
    if (!(await store.remove(name)))
      tell(
        "The keychain did not delete its entry “Novitora”, so it may still be there. Nothing can be opened with it any more.",
      );
    // Another logout may have been first: then this one says the same.
    return kind ?? seen;
  });
  await store.tidy();
  if (kind === "key") {
    tell(`The key is deleted here. It goes on working elsewhere: end it at ${KEYS_PAGE}`);
  } else if (trouble === undefined) {
    tell(
      `Signed out. What was handed out before can still work for up to 10 minutes. To end it at once, disconnect “Novitora command line” at ${KEYS_PAGE}`,
    );
  } else {
    tell(`Signed out here, but the sign-in itself could not be ended: ${trouble}`);
    tell(`Disconnect “Novitora command line” at ${KEYS_PAGE}`);
    done(EXIT_FAILED);
  }
  if (env.NOVITORA_API_KEY?.trim()) tell("NOVITORA_API_KEY is still set here, and commands go on using it.");
};

/** Where a key comes from, in words. */
export const sourceText = ({ from, profile, kept, kind }: Access): string =>
  from === "NOVITORA_API_KEY"
    ? "the variable NOVITORA_API_KEY"
    : `the profile ${profile}, ${kind === "key" ? "a key" : "a sign-in"} kept in ${kept === "keychain" ? "the keychain" : "a file"}`;

const whoami = async (flags: { json?: boolean }, access: Access, { io, signal, clientFor }: SignInContext) => {
  const account = await clientFor(access.apiKey).account.get({ signal });
  const { caller, credits } = account;
  if (flags.json) {
    const { from, profile, kept } = access;
    const { type, name, scopes, caps } = caller;
    const team = { id: account.id, name: account.name, test: account.test };
    io.stdout(`${jsonOf({ from, profile, kept, team, caller: { type, name, scopes, caps }, credits })}\n`);
    return;
  }
  const facts = [
    ["Team", `${account.name}${account.test ? " (a test key: only our sample files, nothing is paid)" : ""}`],
    ["From", sourceText(access)],
    ["Name", caller.name],
    ["Rights", caller.scopes.join(", ")],
    ...caller.caps.map((cap) => ["Limit", capText(cap)]),
    ["Credits", credits.available === null ? "nothing can run out" : `${number(credits.available)} can be spent now`],
  ];
  for (const [what, text] of facts) io.stdout(`${`${what}:`.padEnd(9)}${oneLine(plain(text))}\n`);
};

/** Adds `login`, `logout` and `whoami`. */
export const addSignInCommands = (program: Command, context: SignInContext, access: () => Promise<Access>): void => {
  program
    .command("login")
    .description("Sign in with your browser. The sign-in is kept in the keychain of this computer.")
    .option("--key-stdin", "keep an API key instead; it is read from the standard input")
    .option("--no-keychain", "keep it in a file that only you can read")
    .action((flags: { keyStdin?: boolean; keychain: boolean }) => login(flags, context));
  program
    .command("logout")
    .description("Sign out: delete the sign-in here, and end it at Novitora.")
    .action(() => logout(context));
  program
    .command("whoami")
    .description("Show which key counts, where it comes from, whose it is and what it may still spend.")
    .option("--json", "print as JSON")
    .action(async (flags: { json?: boolean }) => whoami(flags, await access(), context));
};

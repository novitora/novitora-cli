// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { randomBytes } from "node:crypto";
import { open, rm, statfs } from "node:fs/promises";
import { release, type } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClientOptions } from "@novitora/sdk/node";
import { APIError, APITimeoutError, type FileObject, Novitora, NovitoraError } from "@novitora/sdk/node";
import { UsageError } from "./inputs.js";
import { packed, updateOf } from "./packed.js";
import type { Access } from "./sign-in/access.js";
import { SignInError } from "./sign-in/errors.js";
import { VERSION } from "./version.js";

/** One line of `novitora doctor`. */
export interface Check {
  name: string;
  /** `ok`, `warn` for what can wait or was not looked at, `fail` for what is wrong. */
  status: "ok" | "warn" | "fail";
  message: string;
  /** What to do about it. */
  hint: string | null;
}

/** Customers paste this into a mail. So every word here is ours: no key, no link, no path, and nothing that a server said but a code of our API. */
export interface Report {
  version: string;
  ok: boolean;
  checks: Check[];
}

const OURS = "https://api.novitora.com";
/** A big file goes to the second one, and a result comes from the third. */
const OTHERS = [
  { name: "uploads", host: "upload.novitora.com", without: "Without it no big file can be sent." },
  { name: "results", host: "novitorafiles.com", without: "Without it no result can be saved." },
];
const KEY_ENV = "NOVITORA_API_KEY";
const KEYS_PAGE = "novitora.com/account/api-keys";
const PATIENCE_MS = 10_000;
/** A signature of ours is good for five minutes, and a result counts as new from a minute before its job. */
const MOST_OFF_MS = 60_000;

const ok = (name: string, message: string): Check => ({ name, status: "ok", message, hint: null });
const warn = (name: string, message: string, hint: string | null = null): Check => ({
  name,
  status: "warn",
  message,
  hint,
});
const fail = (name: string, message: string, hint: string | null = null): Check => ({
  name,
  status: "fail",
  message,
  hint,
});

/** What came of asking an address: the time of the answer, or why there was none. `isApi`: it does not talk to people. */
type Answer = { isOurs: true; ahead?: number } | { isOurs: false; status?: number; error?: unknown; isApi?: boolean };

/** Asks without the key. The library keeps the headers of a refusal, and a refusal is what each address of ours gives. */
const ask = async (client: Novitora, url: string, signal: AbortSignal): Promise<Answer> => {
  const began = Date.now();
  try {
    const thing = { id: "file_doctor", name: "doctor", size: null, url } as unknown as FileObject;
    const { stream, contentType } = await client.download(thing, { retries: false, timeout: PATIENCE_MS, signal });
    // Not waited for: how long that takes is up to the other side.
    stream.cancel().catch(() => {});
    return { isOurs: false, status: 200, isApi: /json/i.test(contentType ?? "") };
  } catch (error) {
    if (!(error instanceof APIError)) return { isOurs: false, error };
    // Only our answers have a code in them. A filter or the sign-in page of a network has none.
    const theirs = Date.parse(error.headers.get("date") ?? "");
    const { status } = error;
    if (status === 407 || status >= 500) return { isOurs: false, status };
    const kind = error.headers.get("content-type") ?? "";
    const isApi = /json/i.test(kind) || (status === 401 && !/html/i.test(kind));
    if (error.code === undefined) return { isOurs: false, status, isApi };
    return { isOurs: true, ...(Number.isNaN(theirs) ? {} : { ahead: (began + Date.now()) / 2 - theirs }) };
  }
};

interface Cause {
  code?: string;
  statusCode?: number;
  hostname?: string;
  port?: number;
}
const NO_NAME = ["ENOTFOUND", "EAI_AGAIN"];
const NO_WAY = [...NO_NAME, "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "EADDRNOTAVAIL"];

/** A name with several addresses fails once for each of them, and then the port stands only with those. */
const causeOf = (answer: Answer): Cause => {
  if (answer.isOurs) return {};
  const cause = (answer.error as { cause?: Cause & { errors?: Cause[] } } | undefined)?.cause ?? {};
  const { code, statusCode, hostname, port, errors = [] } = cause;
  // Where IPv6 is switched off, that address always says there is no way. The other one knows more.
  const one = errors.find((inner) => !NO_WAY.includes(inner.code ?? "")) ?? errors[0];
  return { code: code || one?.code, statusCode, hostname, port: port ?? one?.port };
};

const WRONG_TIME = ["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID"];
const UNKNOWN_SIGNER = /^(UNABLE_TO_(GET_ISSUER|VERIFY)|(DEPTH_ZERO_)?SELF_SIGNED|CERT_UNTRUSTED)/;

/** The proxy that the library goes through to an address, as the environment names it. */
const proxyFor = (
  url: string,
  env: Record<string, string | undefined>,
): { variable: string; url?: URL } | undefined => {
  const name = url.startsWith("https:") ? "https_proxy" : "http_proxy";
  const variable = [name, name.toUpperCase()].find((one) => env[one]);
  if (!variable) return undefined;
  const address = env[variable] as string;
  return { variable, ...(URL.canParse(address) ? { url: new URL(address) } : {}) };
};

/** What is wrong with the proxy itself, so that no address can be reached. */
const proxyFault = (answers: Answer[], url: string, env: Record<string, string | undefined>): Check | undefined => {
  const proxy = proxyFor(url, env);
  if (!proxy) return undefined;
  const { variable, url: address } = proxy;
  // One address alone can be silent by itself, and one that goes past the proxy says nothing about it.
  const isPast = /\*|novitora/i.test(env.no_proxy || env.NO_PROXY || "");
  const isSilent = (one: Answer) => !one.isOurs && one.error instanceof APITimeoutError;
  if (answers.length > 1 && !isPast && answers.every(isSilent))
    return fail(
      "proxy",
      `the one in ${variable} does not answer`,
      `Correct the address in ${variable}, or clear the variable when this network needs no proxy.`,
    );
  const port = Number(address?.port || (address?.protocol === "https:" ? 443 : 80));
  for (const answer of answers) {
    if (answer.isOurs) continue;
    const { code = "", statusCode, hostname, port: tried } = causeOf(answer);
    if (statusCode === 407 || answer.status === 407)
      return fail(
        "proxy",
        `the one in ${variable} wants a name and a password (407)`,
        `Write them into ${variable} before its address, as name:password@. In a password %2F stands for / and %40 for @.`,
      );
    const isItself =
      (address && hostname === address.hostname && NO_NAME.includes(code)) ||
      (tried === port && /^E(CONN|HOST|NET|TIMEDOUT)/.test(code));
    // The library says so itself when it cannot use the address. That has no cause.
    const isUnreadable = answer.error instanceof NovitoraError && answer.error.name === "NovitoraError";
    if (isItself || isUnreadable)
      return fail(
        "proxy",
        `the one in ${variable} ${isUnreadable ? "has an address that cannot be used" : `cannot be reached (${code})`}`,
        `Correct the address in ${variable}, or clear the variable when this network needs no proxy.`,
      );
  }
  return undefined;
};

/** Why an address gave no answer of ours. */
const reasonOf = (answer: Extract<Answer, { isOurs: false }>): { message: string; hint?: string } => {
  const { code = "", statusCode } = causeOf(answer);
  if (statusCode !== undefined) return { message: `the proxy refuses it (${statusCode})` };
  if (answer.error instanceof APITimeoutError) return { message: `no answer within ${PATIENCE_MS / 1000} seconds` };
  if (answer.status !== undefined && answer.status >= 500)
    return {
      message: `it answers with ${answer.status}`,
      hint: "That passes by itself as a rule. Try again in a few minutes.",
    };
  if (answer.status !== undefined)
    return {
      message: `something else answers in its place (${answer.status})`,
      hint: "Is this a network that wants you to sign in first? Open a web page to see. Else a filter stands between.",
    };
  if (WRONG_TIME.includes(code))
    return { message: `its certificate is not good at the time of this computer (${code})` };
  if (UNKNOWN_SIGNER.test(code))
    return {
      message: `nobody that this computer knows has signed its certificate (${code})`,
      hint: "Does a proxy open the traffic? Then NODE_EXTRA_CA_CERTS has to name the file with your company's certificate.",
    };
  if (NO_NAME.includes(code)) return { message: `this network does not know its name (${code})` };
  return { message: `the connection fails${code ? ` (${code})` : ""}` };
};

/** The beginning and the end of a key, as the page with the keys shows it. Of anything else nothing is shown. */
const shownKey = (key: string): string | undefined => {
  const [, start, rest = ""] = key.match(/^(nvt_[a-z0-9]{1,8}_[a-z0-9]{1,8}_)(.+)$/i) ?? [];
  return start && /^[\w-]{16,}$/.test(rest) ? `${start}…${rest.slice(-4)}` : start && `${start}…`;
};

interface Asking {
  first: Answer | undefined;
  isOurs: boolean;
  signal: AbortSignal;
}
const notAsked = warn("credits", "not known without a key that works");

/**
 * Whatever else answers in the place of our API gets no key. A gateway of your own answers in its own words, but not
 * with a page for people.
 */
const isReached = ({ first, isOurs }: Asking): boolean =>
  first?.isOurs === true || (!isOurs && first?.isOurs === false && first.isApi === true);

const creditsOf = ({
  test,
  credits: { available },
}: {
  test: boolean;
  credits: { available: number | null };
}): Check =>
  available === null
    ? ok("credits", test ? "a test key needs none" : "nothing can run out")
    : available > 0
      ? ok("credits", available.toLocaleString("en"))
      : fail("credits", "none are left", "Buy some at novitora.com/pricing, or use a test key with our sample files.");

/** What `novitora login` keeps. No name of a profile and no path of this computer is shown. */
const checkSignIn = async (
  access: () => Promise<Access | undefined>,
  makeClient: (apiKey: Access["apiKey"]) => Novitora,
  asking: Asking,
): Promise<[key: Check, credits: Check]> => {
  const again = "Sign in again with: novitora login";
  let about = "the sign-in";
  try {
    const found = await access();
    if (!found)
      return [
        fail(
          "key",
          `there is none: nobody is signed in, and ${KEY_ENV} is not set`,
          `Sign in with: novitora login. A script sets ${KEY_ENV}, with a key from ${KEYS_PAGE}.`,
        ),
        notAsked,
      ];
    about = `${found.kind === "key" ? "a key" : "a sign-in"} kept in ${found.kept === "keychain" ? "the keychain" : "a file"}`;
    if (!isReached(asking)) return [warn("key", `${about}, not tried: the API cannot be reached`), notAsked];
    const options = { retries: false, timeout: PATIENCE_MS, signal: asking.signal } as const;
    const account = await makeClient(found.apiKey).account.get(options);
    return [ok("key", `${about}, which works`), creditsOf(account)];
  } catch (error) {
    if (error instanceof UsageError)
      return [
        fail("key", "the profile that is named is not there, or it is for another address of the API", again),
        notAsked,
      ];
    if (error instanceof SignInError && error.code === "keychain_unavailable")
      return [fail("key", "the keychain does not give the sign-in out", `Unlock it. Or: ${again}`), notAsked];
    const hasEnded = error instanceof SignInError && error.code !== "sign_in_unreachable";
    if (hasEnded || (error instanceof APIError && error.status === 401))
      return [fail("key", `${about} has ended`, again), notAsked];
    if (error instanceof APIError && error.status < 500)
      return [fail("key", `${about} is refused for now (${error.status})`, `Look at it at ${KEYS_PAGE}.`), notAsked];
    return [warn("key", `${about}, not tried: its question got no answer. Try again`), notAsked];
  }
};

const checkKey = async (
  key: string,
  makeClient: () => Novitora,
  asking: Asking,
): Promise<[key: Check, credits: Check]> => {
  const { isOurs, signal } = asking;
  const isNew = `Make a new one at ${KEYS_PAGE}, and set it as ${KEY_ENV}.`;
  const shown = shownKey(key);
  const about = `${shown ? `${shown} from` : "the one in"} ${KEY_ENV}`;
  if (/^["'“‘]|["'”’]$/.test(key))
    return [fail("key", `${about} has quotation marks around it`, "Set the variable without them."), notAsked];
  if (/^bearer\b/i.test(key))
    return [fail("key", `${about} begins with the word Bearer`, "Set the variable to the key alone."), notAsked];
  let client: Novitora;
  try {
    client = makeClient();
  } catch {
    const isOwn = /^nvt_[a-z0-9]+_self_[\w-]+$/.test(key);
    return isOwn
      ? [
          fail("key", `${about} belongs to an API in your own network`, "Set NOVITORA_BASE_URL to its address."),
          notAsked,
        ]
      : [
          fail("key", `${about} has a space or another character that no key has`, `Copy it once more. ${isNew}`),
          notAsked,
        ];
  }
  if (!isReached(asking)) return [warn("key", `${about}, not tried: the API cannot be reached`), notAsked];
  try {
    const account = await client.account.get({ retries: false, timeout: PATIENCE_MS, signal });
    return [ok("key", `${about}, a ${account.test ? "test" : "live"} key that works`), creditsOf(account)];
  } catch (error) {
    if (!(error instanceof APIError) || error.status >= 500)
      return [warn("key", `${about}, not tried: its question got no answer. Try again`), notAsked];
    const { status } = error;
    if (status !== 401) {
      const code = isOurs && /^[a-z_]{1,60}$/.test(error.code ?? "") ? `${error.code}, ${status}` : status;
      return [fail("key", `${about} is refused for now (${code})`, `Look at the key at ${KEYS_PAGE}.`), notAsked];
    }
    if (!shown)
      return [fail("key", `${about} is no key of this API: those begin with nvt_live_ or nvt_test_`, isNew), notAsked];
    return [
      fail("key", `${about} is not valid: copied in part, deleted, or its time is over`, `Copy it whole. ${isNew}`),
      notAsked,
    ];
  }
};

/** Numbers of a version, to compare. A preview counts as the version it leads to. */
const numbersOf = (version: string): number[] =>
  (version.match(/^\d+\.\d+\.\d+/)?.[0] ?? "0.0.0").split(".").map(Number);
export const isNewer = (one: string, other: string): boolean => {
  const [a, b] = [numbersOf(one), numbersOf(other)];
  const at = a.findIndex((number, place) => number !== b[place]);
  return at >= 0 && (a[at] as number) > (b[at] as number);
};

/** The line that installs the newest version in the way this one came here. */
const installLine = (cwd: string): string => {
  const here = fileURLToPath(import.meta.url);
  if (here.includes(`${sep}_npx${sep}`)) return "npx novitora@latest";
  return `npm install ${here.startsWith(join(cwd, "node_modules", sep)) ? "" : "--global "}novitora@latest`;
};

/** Asks npm, or the copy of it that a company has. No other command does, and nothing is ever installed by itself. */
const checkVersion = async (
  client: Novitora,
  { env, cwd, signal }: Pick<DoctorContext, "env" | "cwd" | "signal">,
): Promise<Check> => {
  const registry = env.npm_config_registry || env.NPM_CONFIG_REGISTRY || "https://registry.npmjs.org";
  try {
    const url = `${registry.replace(/\/+$/, "")}/novitora/latest`;
    const thing = { id: "file_doctor", name: "latest", size: null, url } as unknown as FileObject;
    const limit = AbortSignal.any([signal, AbortSignal.timeout(PATIENCE_MS)]);
    const answer = await client.download(thing, { retries: false, timeout: PATIENCE_MS, signal: limit });
    const newest = String((JSON.parse(await answer.text()) as { version?: unknown }).version);
    if (!/^\d+\.\d+\.\d+$/.test(newest)) throw new Error("This is no version.");
    if (isNewer(newest, VERSION))
      return warn(
        "version",
        `${VERSION}, and ${newest} is out`,
        packed() ? updateOf(process.execPath, env) : `Install it with: ${installLine(cwd)}`,
      );
    return ok("version", `${VERSION}, the newest`);
  } catch {
    return warn("version", `${VERSION}. npm did not say whether there is a newer one`);
  }
};

const checkClock = (answers: Answer[]): Check => {
  if (answers.some((one) => WRONG_TIME.includes(causeOf(one).code ?? "")))
    return fail(
      "clock",
      `this computer says ${new Date().toISOString().slice(0, 16)} UTC, and no certificate is good then`,
      "Set the clock of this computer, best by itself from the internet.",
    );
  const ahead = answers.flatMap((one) => (one.isOurs && one.ahead !== undefined ? [one.ahead] : []))[0];
  if (ahead === undefined) return warn("clock", "not compared, because no answer of ours told the time");
  const off = Math.abs(ahead);
  if (off <= MOST_OFF_MS) return ok("clock", "right");
  const minutes = Math.round(off / 60_000);
  const [count, unit] =
    minutes < 120
      ? [minutes, "minute"]
      : minutes < 2880
        ? [Math.round(minutes / 60), "hour"]
        : [Math.round(minutes / 1440), "day"];
  return fail(
    "clock",
    `${count} ${unit}${count === 1 ? "" : "s"} ${ahead > 0 ? "ahead" : "behind"}`,
    "Set the clock of this computer, best by itself from the internet. Webhooks and earlier results are checked by it.",
  );
};

/** Really writes, because a full disk and a folder of somebody else show themselves only then. */
const checkFolder = async (cwd: string): Promise<Check> => {
  const path = join(cwd, `.novitora-doctor-${randomBytes(6).toString("hex")}`);
  try {
    const file = await open(path, "wx");
    try {
      await file.writeFile(Buffer.alloc(256 * 1024));
      await file.sync();
    } finally {
      await file.close();
      await rm(path, { force: true });
    }
    const free = await statfs(cwd).then(
      ({ bavail, bsize }) => bavail * bsize,
      () => undefined,
    );
    const size =
      free === undefined
        ? ""
        : `, ${free >= 1e9 ? `${Math.floor(free / 1e9)} GB` : `${Math.floor(free / 1e6)} MB`} free`;
    return ok("folder", `files can be saved in this one${size}`);
  } catch (error) {
    const { code = "" } = error as NodeJS.ErrnoException;
    if (["ENOSPC", "EDQUOT"].includes(code))
      return fail(
        "folder",
        `the disk is full (${code})`,
        "Make room on it, or let the results go elsewhere with --out.",
      );
    return fail(
      "folder",
      `nothing can be saved in this one (${code})`,
      "Go to a folder of your own, or name one with --out.",
    );
  }
};

export interface DoctorContext {
  env: Record<string, string | undefined>;
  cwd: string;
  signal: AbortSignal;
  /** What `novitora login` keeps. Asked only when the variable is not set. */
  access: () => Promise<Access | undefined>;
  /** More client options, for tests. */
  client?: ClientOptions;
}

/** Looks at everything at the same time, and waits for nothing longer than ten seconds, but for a locked keychain. */
export const examine = async ({ env, cwd, signal, access, client: more }: DoctorContext): Promise<Report> => {
  const options = { userAgent: `novitora-cli/${VERSION}`, ...more };
  const asker = new Novitora({ apiKey: null, baseURL: OURS, ...options });
  let base: string | undefined;
  try {
    base = new Novitora({ apiKey: null, baseURL: env.NOVITORA_BASE_URL || OURS, ...options }).baseURL;
  } catch {
    // Told below. Without an address there is nothing to ask.
  }
  const isOurs = base === OURS;

  const [checkedVersion, folder, ...answers] = await Promise.all([
    checkVersion(asker, { env, cwd, signal }),
    checkFolder(cwd),
    ...(base ? [ask(asker, `${base}/v1/account`, signal)] : []),
    ...(isOurs ? OTHERS.map(({ host }) => ask(asker, `https://${host}/doctor`, signal)) : []),
  ]);
  const first = answers[0];
  const clientOf = (apiKey: Access["apiKey"]) => new Novitora({ apiKey, baseURL: base ?? OURS, ...options });
  const asking = { first, isOurs, signal };
  const given = env[KEY_ENV]?.trim();
  const [key, credits]: [Check, Check] = base
    ? await (given
        ? checkKey(given, () => clientOf(env[KEY_ENV] ?? ""), asking)
        : checkSignIn(access, clientOf, asking))
    : [
        warn("key", "not tried, because there is no address to ask"),
        warn("credits", "not known without a key that works"),
      ];
  signal.throwIfAborted();

  const used = ["HTTPS_PROXY", "HTTP_PROXY"].flatMap((name) => [name, name.toLowerCase()]).filter((name) => env[name]);
  const broken = base ? proxyFault(answers, base, env) : undefined;
  const proxy = broken ?? ok("proxy", used.length > 0 ? `set by ${used.join(" and ")}` : "none is set");
  // One address alone can have a slip in it.
  const isOffline = !broken && answers.length > 1 && answers.every((one) => NO_WAY.includes(causeOf(one).code ?? ""));

  const places = [
    {
      name: "api",
      host: isOurs ? "api.novitora.com" : "the address in NOVITORA_BASE_URL",
      without: "Without it nothing works.",
    },
    ...OTHERS,
  ];
  const addresses = answers.map((answer, at): Check => {
    const { name, host, without } = places[at] as (typeof places)[number];
    // A gateway of your own can put its key in by itself. When the key works, that address is the right one.
    if (answer.isOurs || (at === 0 && key.status === "ok")) return ok(name, `${host} answers`);
    if (broken) return fail(name, `${host} is not reached: see proxy`);
    if (isOffline) {
      const { code } = causeOf(answer);
      return at === 0
        ? fail(
            name,
            `${host} is not reached: no network (${code})`,
            "Connect this computer to the internet. A container or a build can have none by its settings.",
          )
        : fail(name, `${host} is not reached: no network (${code})`);
    }
    const { message, hint } = reasonOf(answer);
    const ask = isOurs
      ? `Ask whoever runs the network to let ${host} through.`
      : "Is the address right, and is its server up?";
    return fail(name, `${host}: ${message}`, `${hint ?? ask} ${without}`);
  });
  if (!base)
    addresses.push(
      fail(
        "api",
        "NOVITORA_BASE_URL is no whole address",
        "It has to be whole, with https at its beginning, and hold no name, password or question mark. Clear it to use ours.",
      ),
    );

  const checks = [
    checkedVersion,
    ok(
      "node",
      packed() ? `not needed, this program has all of it inside (Bun ${process.versions.bun})` : process.version,
    ),
    ok("system", `${type()} ${release()}, ${process.arch}`),
    key,
    credits,
    proxy,
    checkClock(answers),
    ...addresses,
    folder,
  ];
  return { version: VERSION, ok: checks.every(({ status }) => status !== "fail"), checks };
};

/** One line for each check, and under what is wrong what to do. */
export const linesOf = ({ checks }: Report): string => {
  const width = Math.max(...checks.map(({ name }) => name.length));
  return checks
    .map(({ name, status, message, hint }) => {
      const line = `${status.padEnd(4)}  ${name.padEnd(width)}  ${message}\n`;
      return hint ? `${line}${" ".repeat(width + 8)}${hint}\n` : line;
    })
    .join("");
};

// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { setTimeout as sleep } from "node:timers/promises";
import { APIError, type components, NotFoundError, NovitoraError, type RequestOptions } from "@novitora/sdk/node";
import { oneLine, plain, quotable, UsageError } from "../inputs.js";
import { type Context, describe, say, sayError } from "../run.js";
import { SignInError } from "../sign-in/errors.js";
import { deliver, lineOf } from "./deliver.js";
import { EVENTS, eventOf } from "./events.js";
import { nearAddress } from "./near.js";
import { settingsOf } from "./settings.js";

type Account = components["schemas"]["Account"];

export interface ListenFlags {
  to: string;
  events?: string[];
  since?: string;
}

const EVERY_MS = 2000;
/** Batches are rarer, and all looks together stay under 40 calls a minute. */
const BATCHES_EVERY = 5;
/** Two things can end in one moment and be seen one after the other. So each look begins a minute before the newest end. */
const OVERLAP_MS = 60_000;
/** Calls to the program at the same time. */
const LANES = 8;
/** Reads of single jobs between two looks: 600 a minute. The account may make 1,200 calls, and the program needs them too. */
const READS_EACH_LOOK = 20;
/** A look that hears nothing is given up soon, because the next one asks for the same again. */
const LOOK: RequestOptions = { retries: false, timeout: 10_000 };

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const durationOf = (text: string): number => {
  const [, count, unit] = /^(\d+)([smhd])$/.exec(text.trim()) ?? [];
  const ms = Number(count) * (UNITS[unit ?? ""] ?? Number.NaN);
  // Farther back than that a date cannot be written.
  if (!(ms <= 36_500 * 86_400_000))
    throw new UsageError(`--since is a time such as 30m, 1h or 2d, not "${quotable(text)}".`);
  return ms;
};

/** `--events a,b --events c` */
const eventsOf = (texts: string[] = []): Set<string> => {
  const names = texts.flatMap((one) => one.split(",")).map((one) => one.trim());
  const wrong = names.find((one) => !EVENTS.includes(one));
  if (wrong !== undefined)
    throw new UsageError(`There is no event "${quotable(wrong)}". There are ${EVENTS.join(", ")}.`);
  return new Set(names.length > 0 ? names : EVENTS);
};

/** Which key this is and which jobs it sees, for whoever wonders why an event does not come. */
export const sightOf = ({ test, caller }: Account): string => {
  const world = test ? "test" : "live";
  const other = test ? "live" : "test";
  const name = `"${oneLine(caller.name)}"`;
  if (caller.type === "app")
    return `Signed in with ${name} (${world}). It sees only the ${world} jobs that ${name} itself started for you. If your program uses an API key, use that key here.`;
  const whose = { team: "a key of the team", person: "a personal key" }[caller.owner] ?? "a key";
  const key = `Uses the key ${name} (${world}, ${whose}, ${caller.scopes.includes("read") ? "with" : "without"} the right "read").`;
  const not = `It sees no ${other} jobs.`;
  if (!caller.scopes.includes("read"))
    return `${key} It sees only the ${world} jobs that this key itself started. If your program uses another key, use that one here, or one of the team with the right "read".`;
  if (caller.owner === "person")
    return `${key} It sees the ${world} jobs that its owner started, with any key or app. ${not} If your program uses a key of the team, use that one here.`;
  if (caller.owner === "team") return `${key} It sees every ${world} job of the team, whoever started it. ${not}`;
  return key;
};

/** The API's own time. Its answers have it in a header, which the library shows with an error alone. */
const timeOfTheApi = async (client: Context["client"], options: RequestOptions): Promise<number> => {
  try {
    await client.jobs.get("job_0", {}, options);
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
    const time = Date.parse(error.headers.get("date") ?? "");
    if (!Number.isNaN(time)) return time;
  }
  // This computer's clock instead would lose events without a word.
  throw new Error("The API did not say what time it is.");
};

/** Something that the API is asked for by the moment it ended: the jobs, or the batches. */
interface Kind {
  name: "job" | "batch";
  /** The next look asks for what ended from here on. */
  from: number;
  /** How many pages the last look had, when it found nothing new. */
  pages: number;
  /** What was seen already, and when it ended. What is older than `from` cannot come again. */
  seen: Map<string, number>;
}
const usualOf = ({ name }: Kind): number => (name === "job" ? 1 : BATCHES_EVERY);
interface Ended {
  name: Kind["name"];
  id: string;
  at: number;
}

/** Hands everything that ends to a program nearby, as our webhooks would, until it is stopped. */
export const listen = async (flags: ListenFlags, context: Context, everyMs = EVERY_MS): Promise<never> => {
  const { client, io, env } = context;
  const url = await nearAddress(flags.to);
  const wanted = eventsOf(flags.events);
  const since = flags.since === undefined ? undefined : durationOf(flags.since);
  const { secret } = await settingsOf(env, url.href);

  const end = new AbortController();
  const stop = () => end.abort();
  context.signal.addEventListener("abort", stop, { once: true });
  const { signal } = end;
  const head = (text: string) => io.stderr(`${oneLine(plain(text))}\n`);

  let isAway = false;
  /** Asks the API until it answers. Only what cannot get better by waiting is an error. */
  const ask = async <T>(call: (options: RequestOptions) => Promise<T>, pause = everyMs): Promise<T> => {
    for (;;) {
      // Each call gets a signal of its own: Node 22 keeps something of every call that hangs on one that lives for days.
      const own = new AbortController();
      const cut = () => own.abort();
      signal.addEventListener("abort", cut, { once: true });
      try {
        signal.throwIfAborted();
        const answer = await call({ ...LOOK, signal: own.signal });
        if (isAway) say(io, "the API answers again. Nothing was missed.");
        isAway = false;
        return answer;
      } catch (error) {
        const isNo = error instanceof APIError && error.status < 500 && ![408, 425, 429].includes(error.status);
        const isSignedOut = error instanceof SignInError && error.code !== "sign_in_unreachable";
        if (signal.aborted || isNo || isSignedOut || !(error instanceof NovitoraError)) throw error;
        if (!isAway) sayError(io, "the API does not answer, so this tries again until it does. ", describe(error));
        isAway = true;
        const asked = error instanceof APIError ? (error.retryAfter ?? 0) * 1000 : 0;
        await sleep(Math.max(pause, asked), undefined, { signal });
      } finally {
        signal.removeEventListener("abort", cut);
      }
    }
  };

  const waiting: Ended[] = [];
  let busy = 0;
  let nextRead = 0;
  let fail: (error: unknown) => void = () => {};
  const failed = new Promise<never>((_, reject) => {
    fail = reject;
  });

  const hand = async ({ name, id }: Ended): Promise<void> => {
    const now = performance.now();
    nextRead = Math.max(nextRead + everyMs / READS_EACH_LOOK, now);
    if (nextRead > now) await sleep(nextRead - now, undefined, { signal });
    // A list leaves out what the tool found, so each one is read by itself, as our server does before it calls.
    const read = async (options: RequestOptions) => {
      try {
        if (name === "job") return await client.jobs.get(id, {}, options);
        return await client.batches.get(id, {}, options);
      } catch (error) {
        if (error instanceof NotFoundError) return undefined;
        throw error;
      }
    };
    const ended = await ask(read);
    // Our server makes no call either about what was deleted meanwhile.
    if (!ended) return say(io, `${id} was deleted before its event went out.`);
    const event = eventOf(name, ended);
    io.stdout(lineOf(event, await deliver(event, { url, secret, signal })));
  };
  const fill = (): void => {
    while (busy < LANES && !signal.aborted) {
      const one = waiting.shift();
      if (!one) return;
      busy++;
      hand(one).then(() => {
        busy--;
        fill();
      }, fail);
    }
  };

  /** Everything of a kind that ended and was not seen yet, the oldest first. */
  const look = async (kind: Kind): Promise<Ended[]> => {
    const pause = usualOf(kind) * everyMs;
    const query = { finished: true, finished_after: new Date(kind.from).toISOString(), limit: 100 };
    // After more than 100 in a minute, all of them would come again with each look until the next one ends. So the time moves on.
    const now = kind.pages > 1 ? await ask((options) => timeOfTheApi(client, options), pause) : 0;
    let count = 0;
    const found = await ask(async (options) => {
      count = 0;
      // By its id, because one can stand on two pages when others end between them.
      const news = new Map<string, Ended & { isWanted: boolean }>();
      const add = (id: string, status: string, at: string | null | undefined, isAlone = true) => {
        count++;
        if (kind.seen.has(id)) return;
        const isWanted = isAlone && wanted.has(`${kind.name}.${status}`);
        news.set(id, { name: kind.name, id, at: Date.parse(at ?? ""), isWanted });
      };
      if (kind.name === "batch") {
        for await (const one of client.batches.list(query, options)) add(one.id, one.status, one.finished_at);
      } else {
        // The jobs of a batch are not told one by one, only the batch as a whole.
        for await (const one of client.jobs.list(query, options))
          add(one.id, one.status, one.finished_at, !one.batch_id);
      }
      return [...news.values()];
    }, pause);
    kind.pages = found.length > 0 ? 1 : Math.ceil(count / 100);
    let newest = Math.max(kind.from + OVERLAP_MS, now);
    for (const { id, at } of found) {
      kind.seen.set(id, at);
      newest = Math.max(newest, at);
    }
    kind.from = newest - OVERLAP_MS;
    for (const [id, at] of kind.seen) if (at < kind.from) kind.seen.delete(id);
    // The list has the newest first, also of those that ended in the same second.
    return found
      .reverse()
      .filter((one) => one.isWanted)
      .sort((a, b) => a.at - b.at);
  };

  const watch = async (): Promise<never> => {
    const account = await client.account.get({ signal });
    head(sightOf(account));
    head(`Secret for this computer: ${secret}   (set it as NOVITORA_WEBHOOK_SECRET)`);
    const start = (await timeOfTheApi(client, { signal })) - (since ?? 0);
    const names = (["job", "batch"] as const).filter((name) => [...wanted].some((one) => one.startsWith(name)));
    const kinds = names.map((name): Kind => ({ name, from: start - OVERLAP_MS, pages: 1, seen: new Map() }));
    const give = (found: Ended[]) => {
      // What ended before the start lies in the first look, because that one begins a minute earlier.
      for (const one of found) if (one.at >= start) waiting.push(one);
      fill();
    };
    for (const kind of kinds) give(await look(kind));
    head(`Waits for events and hands them to ${quotable(url.href)}. Ctrl-C ends it.`);
    const follow = async (kind: Kind): Promise<never> => {
      for (let next = performance.now(); ; ) {
        // One call every two seconds while nothing ends, also when the last minute fills many pages.
        const looks = Math.max(usualOf(kind), kind.pages > 1 ? kind.pages + 1 : 1);
        next = Math.max(next + everyMs * looks, performance.now());
        await sleep(Math.max(next - performance.now(), 0), undefined, { signal });
        give(await look(kind));
      }
    };
    return await Promise.race(kinds.map(follow));
  };

  try {
    return await Promise.race([watch(), failed]);
  } finally {
    const left = waiting.length + busy;
    end.abort();
    context.signal.removeEventListener("abort", stop);
    if (left > 0)
      say(io, `${left} ${left === 1 ? "event was" : "events were"} not handed over. With --since they come again.`);
  }
};

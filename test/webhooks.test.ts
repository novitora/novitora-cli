// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Batch, type components, verifyWebhook } from "@novitora/sdk/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT_FAILED, EXIT_OK, EXIT_REFUSED, EXIT_STOPPED, EXIT_USAGE, run } from "../src/index.js";
import { firstLine } from "../src/webhooks/deliver.js";
import { type Event, eventOf } from "../src/webhooks/events.js";
import { sightOf } from "../src/webhooks/listen.js";
import { isNear } from "../src/webhooks/near.js";

type JobObject = components["schemas"]["Job"];
type Account = components["schemas"]["Account"];

const json = (body: unknown, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const refused = (status: number, code: string, headers = {}) =>
  json(
    { error: { code, message: `about ${code}`, param: null, retryable: false, request_id: "req_1" } },
    status,
    headers,
  );

/** What the API knows of jobs that ended. Its clock is years away from this computer's. */
class Ends {
  now = Date.parse("2031-05-04T10:00:00Z");
  readonly things = new Map<string, { id: string; status: string; finished_at: string; batch_id?: string | null }>();
  readonly requests: string[] = [];
  /** How the API answers instead, while something is wrong. */
  trouble: ((path: string) => Response | Error | undefined) | undefined;
  /** Lets something happen between two pages. */
  onPage: ((from: number) => void) | undefined;
  private count = 0;

  /** A job or a batch that ends `ago` seconds before now. */
  end(status: string, { kind = "job", ago = 0, batch_id = null as string | null } = {}): string {
    const id = `${kind}_${String(++this.count).padStart(18, "0")}`;
    const finished_at = `${new Date(this.now - ago * 1000).toISOString().slice(0, 19)}Z`;
    this.things.set(id, { id, status, finished_at, batch_id });
    return id;
  }

  readonly fetch = async (address: string): Promise<Response> => {
    const url = new URL(address);
    this.requests.push(url.pathname);
    const trouble = this.trouble?.(url.pathname);
    if (trouble instanceof Error) throw trouble;
    if (trouble) return trouble;
    const [, , group, id] = url.pathname.split("/");
    if (group === "account") return json(account({}));
    if (id) {
      const found = this.things.get(id);
      if (!found) return refused(404, "not_found", { date: new Date(this.now).toUTCString() });
      return json({ ...found, data: { pages: 3 } });
    }
    const query = Object.fromEntries(url.searchParams);
    expect(query).toMatchObject({ finished: "true", limit: "100" });
    const kind = group === "batches" ? "batch_" : "job_";
    const all = [...this.things.values()]
      .filter((one) => one.id.startsWith(kind) && one.finished_at >= (query.finished_after as string).slice(0, 19))
      .sort((a, b) =>
        a.finished_at === b.finished_at ? (a.id < b.id ? 1 : -1) : a.finished_at < b.finished_at ? 1 : -1,
      );
    // By place, so that one stands on two pages when another ends between them.
    const from = Number(query.cursor ?? 0);
    const data = all.slice(from, from + 100);
    const next_cursor = from + 100 < all.length ? String(from + 100) : null;
    this.onPage?.(from);
    // A list leaves out what the tools found.
    return json({ data: data.map((one) => ({ ...one, data: null })), next_cursor });
  };
}

const account = ({ test = true, ...caller }: Partial<Account["caller"]> & { test?: boolean }) =>
  ({
    test,
    caller: { type: "key", id: "key_1", name: "Mine", owner: "team", scopes: ["read", "run"], ...caller },
  }) as Account;

let dir: string;
let api: Ends;
/** A developer's program. It checks each call with the library and keeps what came. */
let program: Server;
let to: string;
let events: Event[];
let answer: (request: IncomingMessage, response: ServerResponse) => void;
const secretHere = async () => JSON.parse(await readFile(join(dir, "novitora", "webhook.json"), "utf8")).secret;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "novitora-webhooks-"));
  api = new Ends();
  events = [];
  answer = (_, response) => response.writeHead(204).end();
  program = createServer(async (request, response) => {
    const body = Buffer.concat(await request.toArray());
    try {
      events.push((await verifyWebhook(body, request.headers, { secret: await secretHere() })) as Event);
    } catch (error) {
      return response.writeHead(400, { "content-type": "text/plain" }).end((error as Error).message);
    }
    answer(request, response);
  });
  await new Promise<void>((resolve) => program.listen(0, "127.0.0.1", resolve));
  to = `127.0.0.1:${(program.address() as AddressInfo).port}`;
});
afterEach(async () => {
  program.closeAllConnections();
  program.close();
  await rm(dir, { recursive: true, force: true });
});

const start = (line: string, env: Record<string, string> = { NOVITORA_API_KEY: "nvt_test_eu_1" }) => {
  const stop = new AbortController();
  const said = { out: "", err: "" };
  const exit = run(line.split(" "), {
    client: { fetch: api.fetch as typeof fetch },
    io: {
      stdout: (text) => {
        said.out += text;
      },
      stderr: (text) => {
        said.err += text;
      },
    },
    env: { NOVITORA_BASE_URL: "https://api.test", XDG_CONFIG_HOME: dir, ...env },
    cwd: dir,
    signal: stop.signal,
    lookEvery: 10,
  });
  return { said, exit, stop: () => stop.abort() };
};
const cli = async (line: string, env?: Record<string, string>) => {
  const { said, exit } = start(line, env ?? {});
  return { exit: await exit, ...said };
};
const listen = async (more = "") => {
  const listening = start(`listen --to ${to}${more}`);
  await vi.waitFor(() => expect(listening.said.err).toContain("Waits for events"), 5000);
  return listening;
};
const ids = () => events.map((one) => one.data.id).sort();
const until = (check: () => void) => vi.waitFor(check, { timeout: 30_000, interval: 10 });
/** Enough looks that a second event would have come by now. */
const someLooks = async () => {
  const { length } = api.requests;
  await until(() => expect(api.requests.length).toBeGreaterThan(length + 15));
};

describe("an event", () => {
  it("is what our server sent for the same job", async () => {
    // Ten jobs of different kinds and a batch, as the API showed them, and what it sent to their `webhook_url`.
    const file = await readFile(new URL("webhook-pairs.json", import.meta.url), "utf8");
    const pairs = JSON.parse(file) as { answer: JobObject | Batch; event: Event }[];
    expect(new Set(pairs.map(({ event }) => event.type))).toEqual(
      new Set(["job.succeeded", "job.failed", "job.canceled", "batch.finished"]),
    );
    expect(pairs.length).toBe(11);
    for (const { answer: shown, event } of pairs) {
      const made = eventOf(shown.id.startsWith("batch_") ? "batch" : "job", shown);
      // As text, so that the order counts too.
      expect(JSON.stringify(made)).toBe(JSON.stringify(event));
    }
  });
});

describe("listen", () => {
  it("hands over what ends from now on, once each, also after a time without a network", async () => {
    const before = [api.end("succeeded", { ago: 1 }), api.end("failed", { ago: 30 })];
    const listening = await listen();
    const wanted = [api.end("succeeded"), api.end("failed"), api.end("canceled")];
    await until(() => expect(ids()).toEqual(wanted));
    // The oldest first, though the list begins with the newest, also of those that end in one second.
    expect(api.requests.filter((one) => /job_0+[345]$/.test(one)).map((one) => one.slice(9))).toEqual(wanted);
    // As the API gives it for the job alone, not as its list does.
    expect(events[0]?.data).toMatchObject({ data: { pages: 3 } });
    expect(events[0]?.timestamp).toBe("2031-05-04T10:00:00Z");

    api.trouble = () => new Error("no network");
    await until(() => expect(listening.said.err).toContain("does not answer"));
    // Ten minutes in which many end, some in the same second and more than fit on two pages.
    for (let at = 0; at < 250; at++) {
      if (at % 5 === 0) api.now += 12_000;
      wanted.push(api.end(at % 7 === 0 ? "failed" : "succeeded"));
    }
    await someLooks();
    api.onPage = (from) => {
      if (from !== 100) return;
      api.onPage = undefined;
      wanted.push(api.end("succeeded"));
    };
    api.trouble = undefined;
    await until(() => expect(events.length).toBeGreaterThanOrEqual(wanted.length));
    // One that was written down late, in the minute before the newest.
    wanted.push(api.end("succeeded", { ago: 50 }));
    await until(() => expect(ids()).toContain(wanted.at(-1)));
    await someLooks();
    expect(ids()).toEqual(wanted.sort());
    expect(before.some((id) => ids().includes(id))).toBe(false);

    listening.stop();
    expect(await listening.exit).toBe(EXIT_STOPPED);
    expect(listening.said.out.trim().split("\n").length).toBe(wanted.length);
    // Three are sent at the same time, so any of them can be the first line.
    expect(listening.said.out).toMatch(/^\d\d:\d\d:\d\d {2}job\.succeeded {3}job_\d{18} {2}204 in \d+ ms$/m);
    expect(listening.said.err.match(/does not answer/g)?.length).toBe(1);
    expect(listening.said.err).toContain("the API answers again");
  });

  it("calls no more often after many ended at once", async () => {
    const listening = await listen();
    for (let count = 0; count < 450; count++) api.end("succeeded");
    await until(() => expect(events.length).toBe(450));
    await someLooks();
    // Five pages and the time of the API, for as long as they are the last minute: one call for each look, not six.
    const before = { calls: api.requests.length, at: performance.now() };
    const batches = () => api.requests.filter((one) => one === "/v1/batches").length;
    const batchesBefore = batches();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(api.requests.length - before.calls).toBeLessThan(((performance.now() - before.at) / 10) * 1.3 + 8);
    expect(api.requests.slice(-20)).toContain("/v1/jobs/job_0");
    // Those for batches come as often as ever.
    expect(batches() - batchesBefore).toBeGreaterThan(5);
    // A minute later they are not asked for any more, though nothing else has ended.
    api.now += 90_000;
    await until(() => expect(api.requests.slice(-12)).not.toContain("/v1/jobs/job_0"));
    const late = api.end("succeeded", { ago: 20 });
    await until(() => expect(ids()).toContain(late));
    await someLooks();
    expect(events.length).toBe(451);
    listening.stop();
    await listening.exit;
  });

  it("goes on when single jobs cannot be read, or are deleted", async () => {
    const listening = await listen();
    const [kept, gone] = [api.end("succeeded"), api.end("succeeded")];
    let tries = 0;
    api.trouble = (path) => (path.endsWith(kept) && ++tries < 3 ? refused(503, "not_now") : undefined);
    const find = api.things.get.bind(api.things);
    api.things.get = (id) => (id === gone ? undefined : find(id));
    await until(() => expect(ids()).toEqual([kept]));
    await until(() => expect(listening.said.err).toContain(`${gone} was deleted`));
    listening.stop();
    await listening.exit;
  });

  it("tells of a batch as a whole, and seldom asks for batches", async () => {
    const begin = performance.now();
    const listening = await listen();
    const batch = api.end("finished", { kind: "batch" });
    api.end("succeeded", { batch_id: batch });
    const alone = api.end("succeeded");
    await until(() => expect(events.length).toBe(2));
    await someLooks();
    expect(events.map(({ type }) => type).sort()).toEqual(["batch.finished", "job.succeeded"]);
    expect(ids()).toEqual([batch, alone].sort());
    const looks = (path: string) => api.requests.filter((one) => one === path).length;
    // A fifth of those for the jobs, so together 36 a minute, also while the API does not answer.
    expect(looks("/v1/batches")).toBeLessThanOrEqual(2 + (performance.now() - begin) / 50);
    api.trouble = () => new Error("no network");
    const [before, since] = [looks("/v1/batches"), performance.now()];
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(looks("/v1/batches") - before).toBeLessThanOrEqual(2 + (performance.now() - since) / 50);
    listening.stop();
    await listening.exit;
  });

  it("takes --since by the clock of the API, and only the --events that are asked for", async () => {
    api.end("failed", { ago: 7200 });
    const failed = api.end("failed", { ago: 3000 });
    api.end("succeeded", { ago: 2000 });
    const listening = await listen(" --since 1h --events job.failed");
    await until(() => expect(ids()).toEqual([failed]));
    await someLooks();
    expect(ids()).toEqual([failed]);
    expect(api.requests).not.toContain("/v1/batches");
    listening.stop();
    await listening.exit;
  });

  it("does not take this computer's clock when the API does not tell its own", async () => {
    api.trouble = (path) => (path.endsWith("/job_0") ? refused(404, "not_found") : undefined);
    const { exit, said } = start(`listen --to ${to}`);
    expect(await exit).not.toBe(EXIT_OK);
    expect(said.err).toContain("did not say what time it is");
  });

  it("ends when the key stops working, and says what did not go out", async () => {
    const hanging: ServerResponse[] = [];
    answer = (_, response) => hanging.push(response);
    const listening = await listen();
    api.end("succeeded");
    await until(() => expect(hanging.length).toBe(1));
    api.trouble = () => refused(401, "invalid_api_key");
    expect(await listening.exit).toBe(EXIT_REFUSED);
    expect(listening.said.err).toContain("1 event was not handed over");
    expect(listening.said.err).toContain("about invalid_api_key");
  });

  it("says first which jobs its key sees", async () => {
    const listening = await listen();
    expect(listening.said.err).toMatch(/^Uses the key "Mine" \(test, a key of the team, with the right "read"\)\./);
    expect(listening.said.err).toContain(`Secret for this computer: ${await secretHere()}`);
    listening.stop();
    await listening.exit;
    expect(sightOf(account({ test: false }))).toContain("every live job of the team");
    expect(sightOf(account({ owner: "person" }))).toContain("the test jobs that its owner started");
    for (const owner of ["team", "person"])
      expect(sightOf(account({ owner, scopes: ["run"] }))).toContain("only the test jobs that this key itself started");
    expect(sightOf(account({ type: "app", owner: "app", name: "novitora" }))).toContain(
      'only the test jobs that "novitora" itself started',
    );
  });

  it.each([
    [" --events job.fail", 'no event "job.fail"'],
    [" --since yesterday", "--since is a time such as"],
    ["/x?token=secret --to https://203.0.113.7/x?token=secret", "203.0.113.7 is not on this computer"],
    [" --to 169.254.169.254", "is not on this computer"],
    [" --to ftp://localhost", "is not an address"],
    [" --to http://me:secret@localhost", "cannot have a password"],
  ])("refuses%s before it asks the API anything", async (more, why) => {
    const { exit, err } = await cli(`listen --to ${to}${more}`, { NOVITORA_API_KEY: "nvt_test_eu_1" });
    expect(exit).toBe(EXIT_USAGE);
    expect(err).toContain(why);
    expect(err).not.toContain("secret");
    expect(api.requests).toEqual([]);
  });
});

it("knows what is near", () => {
  const near = [
    "127.0.0.1",
    "127.8.8.8",
    "10.1.2.3",
    "172.31.0.1",
    "192.168.1.9",
    "::1",
    "fd00::1",
    "::ffff:127.0.0.1",
  ];
  const far = [
    "8.8.8.8",
    "172.32.0.1",
    "169.254.169.254",
    "100.100.100.200",
    "::ffff:8.8.8.8",
    "2606:4700::1111",
    // Not fe80::1, which every Mac gives itself.
    "fe80::5ca1:ab1e",
  ];
  expect(near.filter(isNear)).toEqual(near);
  expect(far.filter(isNear)).toEqual([]);
});

describe("trigger", () => {
  it("sends a sample to the address of the last listen, without a key", async () => {
    expect((await cli("trigger")).err).toContain("Say with --to where your program listens");
    const listening = await listen();
    listening.stop();
    await listening.exit;
    const { exit, out } = await cli("trigger job.succeeded");
    expect(exit).toBe(EXIT_OK);
    expect(out).toContain("job.succeeded");
    await cli("trigger --code password_required");
    await cli(`trigger job.succeeded --late --to ${to}`);
    const [good, bad, late] = events.map(({ data }) => data as JobObject);
    expect(good?.download_url).toBe("https://novitora.com/samples/offer.pdf");
    expect(bad).toMatchObject({ status: "failed", outputs: [], error: { code: "password_required" } });
    expect(late).toMatchObject({
      status: "succeeded",
      download_url: null,
      outputs: [{ status: "deleted", url: null }],
    });
    expect(new Set(ids()).size).toBe(3);
  });

  it("has the form of a real event", async () => {
    const file = await readFile(new URL("webhook-pairs.json", import.meta.url), "utf8");
    const pairs = JSON.parse(file) as { event: Event }[];
    for (const type of [
      "job.succeeded",
      "job.failed",
      "job.canceled",
      "batch.finished",
      "batch.canceled",
      "webhook.test",
    ]) {
      await cli(`trigger ${type} --to ${to}`);
      const made = events.at(-1) as Event;
      expect(made.type).toBe(type);
      const real = pairs.find(({ event }) => event.type === type)?.event;
      if (real) expect(Object.keys(made.data).sort()).toEqual(Object.keys(real.data).sort());
    }
  });

  it("sends the same event twice, and one that has to be refused", async () => {
    expect((await cli(`trigger --twice --to ${to}`)).exit).toBe(EXIT_OK);
    expect(events.length).toBe(2);
    expect(events[0]).toEqual(events[1]);
    const refusing = await cli(`trigger --wrong-signature --to ${to}`);
    expect(refusing).toMatchObject({ exit: EXIT_OK, err: expect.stringContaining("that is right") });
    expect(events.length).toBe(2);
    // An address with a slip in it: nothing was checked there.
    program.removeAllListeners("request").on("request", (_, response) => response.writeHead(404).end());
    const lost = await cli(`trigger --wrong-signature --to ${to}/slip`);
    expect(lost).toMatchObject({ exit: EXIT_FAILED, err: expect.stringContaining("answers 400, 401 or 403") });
    // A program that checks nothing.
    const careless = createServer((_, response) => response.end("ok"));
    await new Promise<void>((resolve) => careless.listen(0, "127.0.0.1", resolve));
    const taking = await cli(`trigger --wrong-signature --to localhost:${(careless.address() as AddressInfo).port}`);
    careless.close();
    expect(taking).toMatchObject({ exit: EXIT_FAILED, err: expect.stringContaining("has to check them first") });
  });

  it.each<[string, number, Record<string, string>, string, string]>([
    [
      "an error page",
      500,
      { "content-type": "text/html; charset=utf-8" },
      "<!DOCTYPE html><head><title>Error</title></head><body><pre>TypeError: a &lt; b<br> &nbsp;at x</pre>",
      "your server says: TypeError: a < b   Novitora would try again after 5 s",
    ],
    ["a redirect", 307, { location: "/login?next=secret" }, "", "it leads to /login…, and redirects are not followed"],
    ["a server that asks for time", 503, { "retry-after": "600" }, "", "Novitora would try again after 10 min"],
    ["a server that wants no more", 410, {}, "", "Novitora would not call this address again"],
  ])("says what %s means", async (_, status, headers, body, text) => {
    answer = (_request, response) => response.writeHead(status, headers).end(body);
    const { exit, out } = await cli(`trigger --to ${to}`);
    expect(exit).toBe(EXIT_FAILED);
    expect(out).toContain(`${status} in `);
    expect(out).toContain(text);
    expect(out).not.toContain("secret");
    expect(events.length).toBe(1);
  });

  it("says when nothing listens, and refuses what makes no sense", async () => {
    program.close();
    expect((await cli(`trigger --to ${to}`)).out).toContain(`no answer (nothing listens at ${to})`);
    expect((await cli(`trigger --wrong-signature --to ${to}`)).err).not.toContain("400");
    expect((await cli(`trigger job.succeeded --code x --to ${to}`)).exit).toBe(EXIT_USAGE);
    expect((await cli(`trigger job.done --to ${to}`)).exit).toBe(EXIT_USAGE);
    expect((await cli(`trigger --to ftp://${to}`)).exit).toBe(EXIT_USAGE);
    // An address in the address is no scheme.
    expect((await cli(`trigger --to ${to}/x?from=https://app.test`)).exit).toBe(EXIT_FAILED);
  });

  it("shows one line of what a program says, without what steers a terminal", () => {
    expect(firstLine("application/json", JSON.stringify({ error: "no \u001b[31m" }, null, 2))).toBe(
      '{"error":"no \\u001b[31m"}',
    );
    expect(firstLine("text/plain", "\n\n a\u001b[2Jb \nc")).toBe("a [2Jb");
    expect(firstLine("image/png", "PNG")).toBe("");
    expect(firstLine("", "x".repeat(500)).length).toBe(201);
  });
});

describe("the secret of this computer", () => {
  it("is made once, also by two at the same moment, and nobody else can read it", async () => {
    const both = await Promise.all([1, 2, 3].map(() => cli(`trigger --to ${to}`)));
    expect(both.map(({ exit }) => exit)).toEqual([EXIT_OK, EXIT_OK, EXIT_OK]);
    const secret = await secretHere();
    const listening = await listen();
    listening.stop();
    await listening.exit;
    expect(await secretHere()).toBe(secret);
    if (process.platform !== "win32")
      expect((await stat(join(dir, "novitora", "webhook.json"))).mode & 0o777).toBe(0o600);
  });

  it("is not made anew in silence when its file is broken", async () => {
    await mkdir(join(dir, "novitora"));
    await writeFile(join(dir, "novitora", "webhook.json"), "{");
    expect(await cli(`trigger --to ${to}`)).toMatchObject({
      exit: EXIT_USAGE,
      err: expect.stringContaining("Delete it, and a new secret is made"),
    });
  });
});

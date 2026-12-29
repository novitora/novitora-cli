// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { chmod, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type examine, isNewer, linesOf } from "../src/doctor.js";
import { EXIT_FAILED, EXIT_OK, EXIT_REFUSED, run } from "../src/index.js";
import { VERSION } from "../src/version.js";
import { holdToSchema } from "./schema.js";

// Nothing here asks a real address: `answer` stands for the network. The same faults are played with the packed command
// against real servers, proxies and disks before a release.

const disk = vi.hoisted(() => ({ error: undefined as string | undefined }));
vi.mock("node:fs/promises", async (real) => {
  const all = await real<typeof import("node:fs/promises")>();
  const open = (...args: Parameters<typeof all.open>) =>
    disk.error
      ? Promise.reject(Object.assign(new Error(`${disk.error}: ${args[0]}`), { code: disk.error }))
      : all.open(...args);
  return { ...all, open };
});

const SECRET = "Sup3rS3cretPartOfTheKey8nPd";
const KEY = `nvt_live_eu_${SECRET}`;
const PROXY = "http://ada:pa55word@proxy.corp.test:3128";
let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "novitora-doctor-")));
});
afterEach(async () => {
  disk.error = undefined;
  await rm(dir, { recursive: true, force: true });
});

type Made = Response | string | { code: string; [more: string]: unknown };
const refusal = (status: number, code: string, date = new Date()): Response =>
  Response.json(
    {
      error: {
        code,
        message: `about https://novitora.com/x ${KEY}`,
        param: null,
        retryable: false,
        request_id: "req_1",
      },
    },
    { status, headers: { date: date.toUTCString() } },
  );
interface World {
  /** What an address does, by its host. A text is the code of an error of the network. */
  at?: Record<string, Made>;
  /** What the API says to the key. */
  key?: Made;
  newest?: string;
  now?: Date;
  env?: Record<string, string | undefined>;
}
/** Runs `novitora doctor` in a made-up world, as text and as JSON. */
const doctor = async ({ at = {}, key, newest = "0.0.0", now = new Date(), env = {} }: World = {}) => {
  const asked: { url: string; key: string | undefined }[] = [];
  const answer = async (url: string, init: { headers: Record<string, string> }): Promise<Response> => {
    asked.push({ url, key: init.headers.authorization });
    const { host, pathname } = new URL(url);
    const has = init.headers.authorization !== undefined;
    let made = at[host] ?? at["*"];
    if (!made && host === "registry.npmjs.org") made = Response.json({ version: newest });
    if (!made && pathname.endsWith("/v1/account") && has)
      made = key ?? Response.json({ id: "acct_1", test: false, credits: { available: 1204, held: 0 } });
    made ??= refusal(pathname.endsWith("/v1/account") ? 401 : 404, "not_found", now);
    if (made instanceof Response) return made.clone();
    const about = typeof made === "string" ? { code: made } : made;
    throw Object.assign(new Error(`${about.code} ${host} ${PROXY} ${KEY}`), about);
  };
  const around = {
    client: { fetch: answer as unknown as typeof fetch },
    env: { NOVITORA_API_KEY: KEY, ...env },
    cwd: dir,
  };
  let out = "";
  const io = {
    stdout: (text: string) => {
      out += text;
    },
    stderr: () => {},
  };
  const exit = await run(["doctor"], { ...around, io });
  const text = out;
  out = "";
  expect(await run(["doctor", "--json"], { ...around, io })).toBe(exit);
  holdToSchema(["doctor", "--json"], out);
  const { checks } = JSON.parse(out) as Awaited<ReturnType<typeof examine>>;
  // A customer pastes it into a mail: no key, no link, no name of a file or folder, and no word of a server.
  for (const said of [text, out])
    for (const secret of [SECRET, SECRET.slice(0, 12), "://", dir, "pa55word", "proxy.corp", "req_1", "about "])
      expect(said).not.toContain(secret);
  const wrong = Object.fromEntries(checks.filter((one) => one.status === "fail").map((one) => [one.name, one]));
  return { exit, text, checks, wrong, asked, of: (name: string) => checks.find((one) => one.name === name) };
};
const OURS = ["api.novitora.com", "upload.novitora.com", "novitorafiles.com"];
const everywhere = (made: Made) => ({ "*": made });

describe("doctor", () => {
  it("has a line for everything it looks at when all is well", async () => {
    const { exit, text, checks, asked } = await doctor();
    expect(exit).toBe(EXIT_OK);
    expect(checks.map(({ name, status }) => `${name} ${status}`)).toEqual(
      ["version", "node", "system", "key", "credits", "proxy", "clock", "api", "uploads", "results", "folder"].map(
        (name) => `${name} ok`,
      ),
    );
    expect(text).toContain(`ok    version  ${VERSION}, the newest\n`);
    expect(text).toContain("ok    key      nvt_live_eu_…8nPd from NOVITORA_API_KEY, a live key that works\n");
    expect(text).toContain("ok    credits  1,204\n");
    // The key goes to our API and nowhere else, and only npm is asked beside our three addresses.
    expect(new Set(asked.filter((one) => one.key).map((one) => new URL(one.url).host))).toEqual(new Set([OURS[0]]));
    expect(new Set(asked.map((one) => new URL(one.url).host))).toEqual(new Set([...OURS, "registry.npmjs.org"]));
    expect(await readdir(dir)).toEqual([]);
  });

  it("knows a computer without a network", async () => {
    const { exit, wrong, of } = await doctor({ at: everywhere("ENOTFOUND") });
    expect(exit).toBe(EXIT_FAILED);
    expect(Object.keys(wrong)).toEqual(["api", "uploads", "results"]);
    expect(wrong.api?.message).toContain("no network");
    expect(wrong.api?.hint).toContain("Connect this computer");
    expect(of("key")).toMatchObject({ status: "warn", message: expect.stringContaining("cannot be reached") });
  });

  it("knows a proxy that refuses, and one that is not there", async () => {
    const env = { HTTPS_PROXY: PROXY };
    const asks = await doctor({ env, at: everywhere({ code: "ERR_PROXY_TUNNEL", statusCode: 407 }) });
    expect(asks.exit).toBe(EXIT_FAILED);
    expect(asks.wrong.proxy).toMatchObject({
      message: expect.stringContaining("HTTPS_PROXY wants a name and a password"),
      hint: expect.stringContaining("name:password@"),
    });
    const refuses = await doctor({ env, at: everywhere({ code: "ERR_PROXY_TUNNEL", statusCode: 403 }) });
    expect(refuses.wrong.api?.message).toContain("the proxy refuses it (403)");
    expect(refuses.wrong.uploads?.hint).toContain("let upload.novitora.com through");
    for (const made of [
      { code: "ENOTFOUND", hostname: "proxy.corp.test" },
      { code: "ECONNREFUSED", port: 3128 },
    ])
      expect((await doctor({ env, at: everywhere(made) })).wrong.proxy?.message).toContain("cannot be reached");
    // `localhost` has two addresses, and then the port stands only with the errors of each.
    const both = { code: "", errors: ["ECONNREFUSED", "EADDRNOTAVAIL"].map((code) => ({ code, port: 3128 })) };
    expect((await doctor({ env, at: everywhere(both) })).wrong.proxy?.message).toContain("(ECONNREFUSED)");
    const well = await doctor({ env });
    expect(well.of("proxy")).toMatchObject({ status: "ok", message: "set by HTTPS_PROXY" });
    expect((await doctor({ env: { NO_PROXY: "localhost" } })).of("proxy")?.message).toBe("none is set");
  });

  it("names the one address that a firewall keeps back, and what does not work without it", async () => {
    for (const made of ["ECONNRESET", new Response("<h1>Blocked</h1>", { status: 403 }), new Response("Sign in")]) {
      const { exit, wrong } = await doctor({ at: { "upload.novitora.com": made } });
      expect({ exit, wrong: Object.keys(wrong) }).toEqual({ exit: EXIT_FAILED, wrong: ["uploads"] });
      expect(wrong.uploads?.hint).toContain("no big file can be sent");
    }
    const { wrong } = await doctor({ at: { "novitorafiles.com": "SELF_SIGNED_CERT_IN_CHAIN" } });
    expect(wrong.results?.hint).toContain("NODE_EXTRA_CA_CERTS");
    const busy = await doctor({ at: { "api.novitora.com": refusal(503, "temporarily_unavailable") } });
    expect(busy.wrong.api?.hint).toContain("Try again");
  });

  it("gives the key to nothing that answers in the place of our API", async () => {
    const others = [new Response("<h1>Blocked</h1>", { status: 403 }), new Response("Sign in"), refusal(503, "busy")];
    for (const made of others) {
      const { exit, asked, of } = await doctor({ at: { "api.novitora.com": made } });
      expect(asked.filter((one) => one.key)).toEqual([]);
      expect({ exit, key: of("key")?.status }).toEqual({ exit: EXIT_FAILED, key: "warn" });
    }
    expect((await doctor({ key: refusal(503, "busy") })).of("key")?.message).toContain("Try again");
  });

  it("says what is wrong with a key, and shows only its ends", async () => {
    const no = refusal(401, "invalid_credentials");
    const cases: [key: string | undefined, says: string][] = [
      [KEY, "nvt_live_eu_…8nPd from NOVITORA_API_KEY is not valid"],
      [`ak_${SECRET}`, "the one in NOVITORA_API_KEY is no key of this API"],
      [undefined, "NOVITORA_API_KEY is not set"],
      ["  ", "NOVITORA_API_KEY is not set"],
      [`"${KEY}"`, "quotation marks"],
      [`Bearer ${KEY}`, "the word Bearer"],
      [`“${KEY}”`, "quotation marks"],
      [`${KEY}\u001b[0m`, "nvt_live_eu_… from NOVITORA_API_KEY has a space or another"],
      ["nvt_live_eu_short", "nvt_live_eu_… from"],
      [`nvt_eu_self_${SECRET}`, "your own network"],
    ];
    for (const [key, says] of cases) {
      const { exit, wrong, text } = await doctor({ key: no, env: { NOVITORA_API_KEY: key } });
      expect({ key, exit, message: wrong.key?.message }).toEqual({
        key,
        exit: EXIT_REFUSED,
        message: expect.stringContaining(says),
      });
      expect(wrong.key?.hint).toBeTruthy();
      expect(text).not.toContain("short");
    }
    expect((await doctor({ key: refusal(403, "account_blocked") })).wrong.key?.message).toContain(
      "account_blocked, 403",
    );
  });

  it("knows an empty account and a test key", async () => {
    const account = (test: boolean, available: number | null) =>
      Response.json({ test, credits: { available, held: 0 } });
    expect(await doctor({ key: account(false, 0) })).toMatchObject({ exit: EXIT_REFUSED, wrong: { credits: {} } });
    const { exit, of } = await doctor({ key: account(true, null) });
    expect({ exit, key: of("key")?.message }).toEqual({ exit: EXIT_OK, key: expect.stringContaining("a test key") });
  });

  it("compares the clock with ours", async () => {
    const at = (minutes: number) => doctor({ now: new Date(Date.now() + minutes * 60_000) });
    expect((await at(0.5)).exit).toBe(EXIT_OK);
    expect((await at(12)).wrong.clock).toMatchObject({
      message: "12 minutes behind",
      hint: expect.stringContaining("Set"),
    });
    expect((await at(-60 * 24 * 400)).wrong.clock?.message).toBe("400 days ahead");
    const silent = Response.json({ error: { code: "unauthenticated" } }, { status: 401 });
    expect((await doctor({ at: everywhere(silent) })).of("clock")).toMatchObject({ status: "warn" });
    // So wrong that no certificate is good: then nothing answers.
    const { wrong } = await doctor({ at: everywhere("CERT_NOT_YET_VALID") });
    expect(wrong.clock?.message).toContain("no certificate is good then");
  });

  it("really tries whether the folder can be written", async () => {
    disk.error = "ENOSPC";
    expect((await doctor()).wrong.folder).toMatchObject({ message: "the disk is full (ENOSPC)" });
    disk.error = undefined;
    if (process.getuid?.() === 0 || process.platform === "win32") return;
    await chmod(dir, 0o555);
    const { wrong } = await doctor();
    await chmod(dir, 0o755);
    expect(wrong.folder).toMatchObject({ message: expect.stringContaining("EACCES") });
  });

  it("names a newer version and the line that installs it, which is no fault", async () => {
    const { exit, of } = await doctor({ newest: "9.10.0" });
    expect(exit).toBe(EXIT_OK);
    expect(of("version")).toEqual({
      name: "version",
      status: "warn",
      message: `${VERSION}, and 9.10.0 is out`,
      hint: "Install it with: npm install --global novitora@latest",
    });
    for (const newest of ["<b>", "9.9.9\u001b[2J"]) expect((await doctor({ newest })).text).not.toContain("9.9.9");
    const pairs = [
      ["1.10.0", "1.9.9"],
      ["2.0.0", "1.9.9"],
      ["1.2.1", "1.2.0"],
    ] as const;
    for (const [one, other] of pairs)
      expect([isNewer(one, other), isNewer(other, one), isNewer(one, one)]).toEqual([true, false, false]);
  });

  it("asks only the address that NOVITORA_BASE_URL names, and does not show it", async () => {
    const env = { NOVITORA_BASE_URL: "https://gateway.corp.test/novitora/v1" };
    const { exit, text, asked, checks } = await doctor({ env });
    expect(exit).toBe(EXIT_OK);
    expect(text).toContain("the address in NOVITORA_BASE_URL answers");
    expect(text).not.toContain("corp.test");
    expect(checks.map(({ name }) => name)).not.toContain("uploads");
    expect(new Set(asked.map((one) => new URL(one.url).host))).toEqual(
      new Set(["gateway.corp.test", "registry.npmjs.org"]),
    );
    const slip = await doctor({ env, at: { "gateway.corp.test": "ENOTFOUND" } });
    expect(slip.wrong.api?.message).toContain("does not know its name");
    expect(slip.wrong.api?.hint).toContain("Is the address right");
    const headers = { "content-type": "text/html" };
    for (const page of [200, 401, 404].map((status) => new Response("<h1>Hi</h1>", { status, headers })))
      expect((await doctor({ env, at: { "gateway.corp.test": page } })).asked.some((one) => one.key)).toBe(false);
    for (const answer of [Response.json({}), Response.json({}, { status: 404 }), new Response("", { status: 401 })])
      expect((await doctor({ env, at: { "gateway.corp.test": answer } })).asked.some((one) => one.key)).toBe(true);
    // The words of such an address are its own.
    const no = await doctor({ env, key: refusal(403, "corp_gateway") });
    expect(no.wrong.key?.message).toContain("refused for now (403)");
    // Without https a proxy says so itself.
    const plain = { NOVITORA_BASE_URL: "http://gateway.corp.test", HTTP_PROXY: PROXY };
    const proxied = await doctor({ env: plain, at: { "gateway.corp.test": refusal(407, "proxy_auth") } });
    expect(proxied.asked.filter((one) => one.key)).toEqual([]);
    expect({ exit: proxied.exit, wrong: Object.keys(proxied.wrong) }).toEqual({
      exit: EXIT_FAILED,
      wrong: ["proxy", "api"],
    });
    const { wrong, asked: none } = await doctor({ env: { NOVITORA_BASE_URL: "gateway.corp.test" } });
    expect(wrong.api?.message).toBe("NOVITORA_BASE_URL is no whole address");
    expect(none.some((one) => one.key)).toBe(false);
  });

  it("puts what to do under the line that it belongs to", () => {
    const checks = [{ name: "clock", status: "fail" as const, message: "2 hours ahead", hint: "Set it." }];
    expect(linesOf({ version: "1", ok: false, checks })).toBe("fail  clock  2 hours ahead\n             Set it.\n");
  });
});

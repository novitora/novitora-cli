// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT_FAILED, EXIT_OK, EXIT_REFUSED, EXIT_USAGE, run } from "../src/index.js";
import { accessOf } from "../src/sign-in/access.js";
import { type Keychain, NoAnswerError, runProgram } from "../src/sign-in/keychain.js";
import { withLock } from "../src/sign-in/lock.js";
import { type Send, sendOnce } from "../src/sign-in/server.js";
import { type Profile, ProfileStore } from "../src/sign-in/store.js";
import { Api } from "./api.js";
import { holdToSchema } from "./schema.js";
import { SignInServer } from "./sign-in-server.js";

const isWindows = process.platform === "win32";
const LIVE_KEY = "nvt_live_eu_topsecret";
let dir: string;
let api: Api;
let server: SignInServer;
let entries: Map<string, string>;
let keychain: Keychain;
/** What the person does with the page. */
let person: (page: string) => unknown;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "novitora-sign-in-")));
  api = new Api();
  server = new SignInServer();
  await server.start();
  entries = new Map();
  keychain = async (ask, account, value) => {
    if (ask === "set") entries.set(account, value ?? "");
    if (ask === "delete") entries.delete(account);
    return entries.get(account) ?? null;
  };
  person = (page) => fetch(server.yes(page));
  team = "Acme Ltd";
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.stop();
  await rm(dir, { recursive: true, force: true });
});

/** The API names its sign-in server at its own address, and here both are one. */
const send: Send = (address, form) => sendOnce(address.replace("https://api.test", server.address), form);
const caps = [{ of: "app", period: "month", credits: 1000, spent: 13, resets_at: "2027-01-01T00:00:00Z" }];
let team: string;
/** The API takes what the sign-in server gave, and one key. */
const guarded = async (address: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(new Request(address, init).url);
  const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
  if (token && token !== LIVE_KEY && !server.knows(token))
    return Response.json({ error: { code: "invalid_key", message: "No such key." } }, { status: 401 });
  // `listen` asks for a job that nobody has, to learn the time.
  if (url.pathname === "/v1/jobs/job_0") {
    const headers = { date: new Date().toUTCString() };
    return Response.json({ error: { code: "not_found", message: "No such job." } }, { status: 404, headers });
  }
  if (url.pathname === "/v1/batches") return Response.json({ data: [], next_cursor: null });
  if (url.pathname !== "/v1/account") return api.fetch(address, init);
  const isApp = token !== LIVE_KEY;
  const caller = { type: isApp ? "app" : "key", name: "Novitora command line", scopes: ["read", "run"] };
  return Response.json({
    id: "acct_1",
    name: team,
    test: false,
    credits: { available: 4210, held: 0 },
    caller: { ...caller, caps: isApp ? caps : [] },
  });
};
interface Around {
  env?: Record<string, string>;
  stdin?: string;
  lines?: string[];
  patience?: number;
  send?: Send;
  limit?: number;
}
const cli = async (
  line: string,
  { env, stdin = "", lines = [], patience = 20_000, send: sent = send, limit = 4000 }: Around = {},
) => {
  let out = "";
  let err = "";
  const exit = await run(line.split(" "), {
    client: { fetch: guarded as typeof fetch },
    io: {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      stdin: async () => stdin,
    },
    env: {
      NOVITORA_BASE_URL: "https://api.test",
      XDG_CONFIG_HOME: join(dir, "config"),
      APPDATA: join(dir, "config"),
      DISPLAY: ":0",
      ...env,
    },
    cwd: dir,
    lookEvery: 10,
    signal: AbortSignal.timeout(limit),
    signIn: {
      keychain,
      send: sent,
      patience,
      open: (page) => void person(page),
      lines: async function* () {
        yield* lines;
      },
    },
  });
  holdToSchema(line.split(" "), out);
  // No command may ever show one.
  for (const secret of [...server.secrets, LIVE_KEY]) expect(out + err).not.toContain(secret);
  return { exit, out, err };
};
const folder = () => join(dir, "config", "novitora");
const files = async () =>
  (await readdir(folder(), { recursive: true }).catch(() => [])).filter((one) => one.includes("."));
const everything = async () => {
  const found = await readdir(dir, { recursive: true, withFileTypes: true });
  const texts = found.filter((one) => one.isFile()).map((one) => readFile(join(one.parentPath, one.name), "utf8"));
  return (await Promise.all(texts)).join("\n");
};
const letter = () => writeFile(join(dir, "letter.docx"), "Dear Ada");
/** Every token is so old that the next command renews it. */
const shortLived = () => {
  server.life = 0.001;
};

describe("novitora login", () => {
  it("signs in through the browser, keeps nothing readable on the disk, and converts a file", async () => {
    await letter();
    const { exit, out, err } = await cli("login");
    expect({ exit, out }).toEqual({ exit: EXIT_OK, out: "" });
    expect(err).toContain("Signed in to Acme Ltd. The sign-in is kept in the keychain of this computer.");
    expect(err).toContain("may spend 1,000 credits a month");
    expect(entries.size).toBe(1);
    const disk = await everything();
    for (const secret of [...server.secrets, ...entries.values()]) expect(disk).not.toContain(secret);
    expect((await cli("convert letter.docx --to pdf")).exit).toBe(EXIT_OK);
    const { out: who } = await cli("whoami");
    expect(who).toContain("Acme Ltd");
    expect(who).toContain("the profile default, a sign-in kept in the keychain");
    expect(who).toContain("987 of 1,000 credits a month left for this command");
  });

  it("prints the name of a team as text, whatever stands in it", async () => {
    team = "Acme\u001b[2J\u009b\u202e\rLtd";
    const said = [await cli("login"), await cli("whoami"), await cli("whoami --json"), await cli("logout")];
    expect(said.map(({ exit }) => exit)).toEqual([EXIT_OK, EXIT_OK, EXIT_OK, EXIT_OK]);
    for (const { out, err } of said) expect(out + err).not.toMatch(/[^\P{Cc}\n]|\u202e/u);
    expect(JSON.parse(said[2]?.out ?? "").team.name).toBe(team);
  });

  it("takes the address that somebody copied from a browser on another computer", async () => {
    let opened = 0;
    person = () => opened++;
    const lines = ["http://127.0.0.1:1/callback?code=stolen&state=other"];
    let give: (page: string) => void = () => {};
    const page = new Promise<string>((resolve) => {
      give = resolve;
    });
    let err = "";
    const exit = await run(["login"], {
      client: { fetch: guarded as typeof fetch },
      io: {
        stdout: () => {},
        stderr: (text) => {
          err += text;
          if (text.trim().startsWith("http")) give(text.trim());
        },
      },
      env: { NOVITORA_BASE_URL: "https://api.test", XDG_CONFIG_HOME: dir, APPDATA: dir, SSH_CONNECTION: "1 2 3 4" },
      signIn: {
        keychain,
        send,
        open: person,
        lines: async function* () {
          yield* lines;
          yield ` ${server.yes(await page)}\r`;
        },
      },
    });
    expect({ exit, opened }).toEqual({ exit: EXIT_OK, opened: 0 });
    expect(err).toContain("That is not the address where the browser ended.");
  });

  it("listens to nobody but the page it opened", async () => {
    person = async (page) => {
      const back = new URL(server.back(page, { code: "stolen" }));
      const others = [
        `${back.origin}/`,
        back.href.replace(/state=[^&]*/, "state=x"),
        back.href.replace(/iss=[^&]*/, ""),
      ];
      for (const one of others) expect((await fetch(one)).status).toBe(404);
      await fetch(server.back(page, { error: "access_denied" }));
    };
    const { exit, err } = await cli("login");
    expect(exit).toBe(EXIT_FAILED);
    expect(err).toContain("the answer in the browser was no");
    expect(await files()).toEqual([]);
  });

  it("signs in nowhere when an address speaks for another API", async () => {
    let opened = 0;
    person = () => opened++;
    const evil: Send = (address, form) => send(address.replace("https://evil.test", "https://api.test"), form);
    const { exit, err } = await cli("login", { env: { NOVITORA_BASE_URL: "https://evil.test" }, send: evil });
    expect({ exit, opened }).toEqual({ exit: EXIT_FAILED, opened: 0 });
    expect(err).toContain("evil.test is not the address that a sign-in is made for");
  });

  it("ends with a sentence when the browser never answers, and where nobody can answer", async () => {
    person = () => {};
    const { exit, err } = await cli("login", { patience: 50 });
    expect(exit).toBe(EXIT_FAILED);
    expect(err).toContain("Nobody answered in the browser");
    expect((await cli("login", { env: { CI: "true" } })).exit).toBe(EXIT_USAGE);
  });

  it("keeps the sign-in in a file of its owner when there is no keychain, and says so", async () => {
    let asked = 0;
    keychain = async () => {
      asked++;
      throw new Error("this system has none that can be reached");
    };
    const { err } = await cli("login");
    // Once and no more: one that hangs takes three seconds each time.
    expect(asked).toBe(1);
    expect(err).toContain("default.json, which only you can read.");
    expect(err).toContain("No keychain took it: this system has none");
    const { mode } = await stat(join(folder(), "profiles", "default.json"));
    if (!isWindows) expect(mode & 0o777).toBe(0o600);
    expect((await cli("whoami")).exit).toBe(EXIT_OK);
    // Nothing ever got into a keychain, so nothing can be left in one.
    expect((await cli("logout")).err).not.toContain("keychain");
  });

  it("ends a keychain that hangs", async () => {
    const began = Date.now();
    const hangs = { file: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], input: "x" };
    await expect(runProgram(hangs, 300)).rejects.toThrow("did not answer");
    expect(Date.now() - began).toBeLessThan(5000);
  });

  it("keeps a key from a pipe, and none that the API refuses", async () => {
    expect((await cli("login --key-stdin", { stdin: "nvt_live_eu_wrong\n" })).exit).toBe(EXIT_REFUSED);
    expect(await files()).toEqual([]);
    expect((await cli("login --key-stdin --profile acme", { stdin: `${LIVE_KEY}\n` })).exit).toBe(EXIT_OK);
    expect(await everything()).not.toContain(LIVE_KEY);
    const { out } = await cli("whoami --profile acme --json");
    expect(JSON.parse(out)).toMatchObject({ from: "profile", profile: "acme", kept: "keychain" });
  });

  it("sends no key that cannot be right", async () => {
    for (const stdin of ["nvt_live_self_0123456789abcdef", "nvt_live_eu_two words"]) {
      const { exit, err } = await cli("login --key-stdin", { stdin, env: { NOVITORA_BASE_URL: "" } });
      expect({ exit, err }).toMatchObject({ exit: EXIT_USAGE, err: expect.stringMatching(/your own network|a space/) });
    }
    expect(await files()).toEqual([]);
  });
});

describe("which key counts", () => {
  it("is the variable first, then the profile that is named, then the plain sign-in", async () => {
    await cli("login");
    await cli("login --profile acme");
    const from = async (line: string, env = {}) => {
      const { from: source, profile } = JSON.parse((await cli(`whoami --json${line}`, { env })).out);
      return profile ?? source;
    };
    expect(await from("")).toBe("default");
    expect(await from("", { NOVITORA_PROFILE: "acme" })).toBe("acme");
    expect(await from(" --profile default", { NOVITORA_PROFILE: "acme" })).toBe("default");
    expect(await from(" --profile acme", { NOVITORA_API_KEY: LIVE_KEY })).toBe("NOVITORA_API_KEY");
    const missing = await cli("whoami --profile nobody");
    expect(missing.exit).toBe(EXIT_USAGE);
    expect(missing.err).toContain("There are: acme, default");
    expect((await cli("whoami --profile ../x")).exit).toBe(EXIT_USAGE);
  });

  it("is never sent to another address than the one it was made for", async () => {
    await cli("login");
    const before = api.requests.length;
    const { exit } = await cli("account", { env: { NOVITORA_BASE_URL: "https://evil.test" } });
    expect({ exit, sent: api.requests.length - before }).toEqual({ exit: EXIT_USAGE, sent: 0 });
  });
});

describe("a sign-in that has to be renewed", () => {
  it("is renewed once when many commands need it at the same moment", async () => {
    shortLived();
    await cli("login");
    server.life = 86_400;
    const all = await Promise.all(Array.from({ length: 12 }, () => cli("whoami")));
    expect(all.map(({ exit }) => exit)).toEqual(all.map(() => EXIT_OK));
    expect(server.asked).toEqual(["authorization_code", "refresh_token"]);
  });

  it("still finds the work of before, so that nothing is paid twice", async () => {
    await letter();
    shortLived();
    await cli("login");
    await cli("convert letter.docx --to pdf");
    await cli("convert letter.docx --to pdf --overwrite");
    // Also after signing in anew.
    await cli("login");
    await cli("convert letter.docx --to pdf --overwrite");
    expect(api.paid).toBe(1);
    expect(server.asked.filter((one) => one === "refresh_token").length).toBeGreaterThan(1);
  });

  it("goes on with what it has while the sign-in server is away, for as long as that is good", async () => {
    await cli("login");
    const began = Date.now();
    server.away = true;
    const clock = vi.spyOn(Date, "now").mockReturnValue(began + 86_000_000);
    expect((await cli("whoami")).exit).toBe(EXIT_OK);
    clock.mockReturnValue(began + 87_000_000);
    const { exit, err } = await cli("whoami");
    expect(exit).toBe(EXIT_FAILED);
    expect(err).toContain("could not be reached to sign in: it answered 503");
  });

  it("does not ask a sign-in server that is away before each request", async () => {
    await cli("login");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_000_000);
    let asked = 0;
    const away: Send = async () => {
      asked++;
      return { status: 503, body: {} };
    };
    for (const name of ["a", "b", "c"]) await writeFile(join(dir, `${name}.docx`), name);
    expect((await cli("convert a.docx b.docx c.docx --to pdf", { send: away })).exit).toBe(EXIT_OK);
    expect(asked).toBe(3);
  });

  it("waits with a folder until a sign-in server that is away is back", async () => {
    await cli("login");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 172_800_000);
    // The pauses between two looks, and no other time.
    const wait = globalThis.setTimeout;
    const quick = (go: () => void, ms?: number) => wait(go, ms === undefined || ms % 1000 || ms === 15_000 ? ms : 5);
    vi.spyOn(globalThis, "setTimeout").mockImplementation(quick as typeof setTimeout);
    let asked = 0;
    const away: Send = async (address, form) => (++asked < 14 ? { status: 503, body: {} } : send(address, form));
    for (const name of ["a", "b"]) await writeFile(join(dir, `${name}.docx`), name);
    const { exit, err } = await cli("convert a.docx b.docx --to pdf", { send: away, limit: 30_000 });
    expect(err).toContain("The sign-in server does not answer. It goes on by itself");
    expect(exit).toBe(EXIT_OK);
  });

  it.each([
    ["another account", { account: { id: "acct_2", name: "Other Ltd" } }],
    ["another address", { api: "https://other.test" }],
  ])("never goes on with %s that was signed in under the same name", async (_, change) => {
    await cli("login");
    const store = new ProfileStore({ XDG_CONFIG_HOME: join(dir, "config"), APPDATA: join(dir, "config") }, keychain);
    const env = { NOVITORA_BASE_URL: "https://api.test" };
    // A long run of the one account, which needs its next token after the other one has signed in.
    const access = await accessOf(env, undefined, store, send);
    const token = access?.apiKey as () => Promise<string>;
    expect(server.knows(await token())).toBe(true);
    const other = (await store.read("default")) as Profile;
    await store.add({ ...other, ...change }, true);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_390_000);
    await expect(token()).rejects.toThrow("another account");
  });

  it("ends `listen` too when somebody signs out while it runs", async () => {
    await cli("login");
    const now = Date.now;
    const isEnded = () => server.signIns.some(({ ended }) => ended);
    vi.spyOn(Date, "now").mockImplementation(() => now() + (isEnded() ? 86_390_000 : 0));
    setTimeout(() => {
      for (const one of server.signIns) one.ended = true;
    }, 300);
    const { exit, err } = await cli("listen --to localhost:3000/novitora");
    expect(err).toContain("Waits for events");
    expect(exit).toBe(EXIT_REFUSED);
    expect(err).toContain("Sign in again with: novitora login");
  });

  it("says how to sign in again once it has ended", async () => {
    await cli("login --profile acme");
    for (const one of server.signIns) one.ended = true;
    const { exit, err } = await cli("account --profile acme");
    expect(exit).toBe(EXIT_REFUSED);
    expect(err).toContain("Sign in again with: novitora login --profile acme");
  });
});

describe("novitora logout", () => {
  it("leaves nothing on the computer and ends the sign-in", async () => {
    await cli("login");
    const { exit, err } = await cli("logout");
    expect(exit).toBe(EXIT_OK);
    expect(err).toContain("up to 10 minutes");
    expect(server.signIns.every(({ ended }) => ended)).toBe(true);
    expect(entries.size).toBe(0);
    expect(await readdir(join(dir, "config"))).toEqual([]);
    expect((await cli("logout")).exit).toBe(EXIT_USAGE);
  });

  it("deletes it here also when the server cannot be reached, and says what is left to do", async () => {
    await cli("login");
    server.away = true;
    const { exit, err } = await cli("logout");
    expect(exit).toBe(EXIT_FAILED);
    expect(err).toContain("Disconnect “Novitora command line” at https://novitora.com/account/api-keys");
    expect(await files()).toEqual([]);
  });

  it("leaves nothing in a keychain that was away for a while", async () => {
    const works = keychain;
    // It takes an entry, does not answer after that, and is back when the person signs out. The second time it does not
    // even say that it took one.
    const silent = new NoAnswerError("it did not answer within 3 seconds");
    keychain = async (ask, ...more) => {
      if (ask !== "set") throw silent;
      await works(ask, ...more);
      if (entries.size === 2) throw silent;
      return null;
    };
    await cli("login");
    await cli("login");
    expect(entries.size).toBe(2);
    keychain = works;
    expect((await cli("logout")).exit).toBe(EXIT_OK);
    expect(entries.size).toBe(0);
  });

  it("says the same when two do it at once", async () => {
    await cli("login --key-stdin", { stdin: LIVE_KEY });
    for (const { exit, err } of await Promise.all([cli("logout"), cli("logout")])) {
      expect(exit).toBe(EXIT_OK);
      expect(err).toContain("The key is deleted here.");
    }
  });

  it("does not take the folder from a login that waits", async () => {
    await cli("login --key-stdin", { stdin: LIVE_KEY });
    const works = keychain;
    let login: ReturnType<typeof cli> | undefined;
    // The login starts while the logout holds the lock: the other way round, the logout would rightly end the new sign-in.
    keychain = async (ask, ...more) => {
      if (ask === "delete" && !login) {
        login = cli("login");
        await vi.waitFor(() => expect(server.signIns).toHaveLength(1), 4000);
      }
      return works(ask, ...more);
    };
    const out = await cli("logout");
    const back = await login;
    expect([out.exit, back?.exit, back?.err]).toEqual([
      EXIT_OK,
      EXIT_OK,
      expect.stringContaining("Signed in to Acme Ltd"),
    ]);
    expect((await cli("whoami")).exit).toBe(EXIT_OK);
  });

  it("deletes a kept key also when the keychain does not open", async () => {
    await cli("login --key-stdin", { stdin: LIVE_KEY });
    const works = keychain;
    keychain = async (ask, ...more) => {
      if (ask === "get") throw new Error("it is locked, or it refused");
      return works(ask, ...more);
    };
    const { exit, err } = await cli("logout");
    expect(exit).toBe(EXIT_OK);
    expect(err).toContain("The key is deleted here.");
    expect(await files()).toEqual([]);
  });

  it("ends a sign-in that took the place of a key while it waited", async () => {
    await cli("login --key-stdin", { stdin: LIVE_KEY });
    const works = keychain;
    let isHeld = false;
    keychain = async (ask, ...more) => {
      // The login holds the lock from here on, and the key is still what the file names.
      if (ask === "set") {
        isHeld = true;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return works(ask, ...more);
    };
    const login = cli("login");
    await vi.waitUntil(() => isHeld);
    const { err } = await cli("logout");
    expect((await login).exit).toBe(EXIT_OK);
    expect(err).toContain("Signed out.");
    expect(server.signIns.every(({ ended }) => ended)).toBe(true);
  });

  it("goes by the newest sign-in only", async () => {
    await cli("login");
    await cli("login");
    expect(server.signIns.map(({ ended }) => ended)).toEqual([true, false]);
    expect(entries.size).toBe(1);
  });
});

describe("the lock", () => {
  it("is taken over from a program that is gone, by one command at a time", async () => {
    const path = join(dir, "a.lock");
    const { pid } = spawnSync(process.execPath, ["--version"]);
    await writeFile(path, JSON.stringify({ id: "gone", pid, host: hostname() }));
    let inside = 0;
    let most = 0;
    const work = async () => {
      most = Math.max(most, ++inside);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inside--;
    };
    await Promise.all(Array.from({ length: 12 }, () => withLock(path, work)));
    expect(most).toBe(1);
    expect(await readdir(dir)).toEqual([]);
  });
});

describe("novitora doctor", () => {
  const keyOf = async (around?: Around) => {
    const { exit, out } = await cli("doctor --json", around);
    const { checks } = JSON.parse(out) as { checks: { name: string; status: string; message: string; hint: string }[] };
    const { status, message, hint } = checks.find(({ name }) => name === "key") ?? {};
    return {
      exit,
      key: `${status}: ${message}`,
      hint,
      credits: checks.find(({ name }) => name === "credits")?.message,
    };
  };

  it("looks at the sign-in when the variable is not set", async () => {
    expect(await keyOf()).toMatchObject({ exit: EXIT_REFUSED, key: expect.stringContaining("nobody is signed in") });
    await cli("login");
    const good = { key: "ok: a sign-in kept in the keychain, which works", credits: "4,210" };
    expect(await keyOf()).toMatchObject(good);
    expect(await keyOf({ env: { NOVITORA_PROFILE: "secret-client" } })).toMatchObject({
      exit: EXIT_REFUSED,
      key: "fail: the profile that is named is not there, or it is for another address of the API",
    });
    for (const one of server.signIns) one.ended = true;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_390_000);
    expect(await keyOf()).toMatchObject({
      exit: EXIT_REFUSED,
      key: "fail: a sign-in kept in the keychain has ended",
      hint: "Sign in again with: novitora login",
    });
  });

  it("says so when the keychain is locked", async () => {
    await cli("login");
    keychain = async () => {
      throw new Error("it is locked, or it refused");
    };
    expect((await keyOf()).key).toBe("fail: the keychain does not give the sign-in out");
  });
});

// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { SignInError } from "./errors.js";
import type { SignInServer, Tokens } from "./server.js";

type Env = Record<string, string | undefined>;

/** Somebody new makes an account on the way, with a code from an email. */
const PATIENCE_MS = 10 * 60_000;

export interface Around {
  env: Env;
  signal: AbortSignal;
  tell: (text: string) => void;
  /** Prints an address on a line of its own, so that it can be copied. */
  show: (address: string) => void;
  open: (address: string) => void;
  /** What somebody types or pastes, line by line. It ends when nobody can. */
  lines: (signal: AbortSignal) => AsyncIterable<string>;
  patience?: number;
}

/** A program for the page, which no shell reads: an address is full of characters that a shell would act on. */
export const openPage = (address: string): void => {
  const [file, ...args] =
    process.platform === "darwin"
      ? ["/usr/bin/open", address]
      : process.platform === "win32"
        ? // By its whole path: Windows would look in the current folder first.
          [
            join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"),
            "url.dll,FileProtocolHandler",
            address,
          ]
        : ["xdg-open", address];
  const child = spawn(file as string, args, { stdio: "ignore", detached: true });
  // The address is on the screen in any case.
  child.on("error", () => {});
  child.unref();
};

/** Would a page that opens here be seen by the person? Over SSH it opens in front of nobody. */
export const hasBrowser = (env: Env): boolean => {
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return false;
  return process.platform !== "linux" || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY || env.WSL_DISTRO_NAME);
};

const PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Novitora</title><body style="font:18px/1.5 system-ui,sans-serif;max-width:32em;margin:20vh auto;padding:0 1em">
<h1 style="font-size:1.4em">Go back to your terminal</h1><p>It says whether you are signed in. You can close this page.</p>`;

const listen = (server: Server): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });

/**
 * Asks a person in their browser. The answer comes back to a port of this computer, or, when the browser runs on another
 * one, as an address that the person pastes here.
 */
export const signInWithBrowser = async (server: SignInServer, around: Around): Promise<Tokens> => {
  const { signal, tell, show, patience = PATIENCE_MS } = around;
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(24).toString("base64url");
  const over = new AbortController();
  const until = AbortSignal.any([signal, over.signal]);

  let answer: (code: string) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const code = new Promise<string>((resolve, reject) => {
    answer = resolve;
    fail = reject;
  });
  // It can fail before anybody waits for it.
  code.catch(() => {});

  /** True when this was the answer to our question. Anything else on this computer can knock here too. */
  const take = (query: URLSearchParams): boolean => {
    if (query.get("state") !== state || !server.isFrom(query)) return false;
    const given = query.get("code");
    if (given) answer(given);
    else if (query.get("error") === "access_denied")
      fail(new SignInError("Nobody was signed in: the answer in the browser was no.", "sign_in_failed"));
    else {
      const why = (query.get("error") ?? "no reason given").slice(0, 60);
      fail(new SignInError(`Nobody was signed in: the sign-in server refused (${why}).`, "sign_in_failed"));
    }
    return true;
  };

  const door = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url ?? "/", "http://127.0.0.1");
    const isOurs = request.method === "GET" && pathname === "/callback" && take(searchParams);
    response.writeHead(isOurs ? 200 : 404, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      "referrer-policy": "no-referrer",
      connection: "close",
    });
    response.end(isOurs ? PAGE : "Not found.");
  });
  const port = await listen(door);
  const back = `http://127.0.0.1:${port}/callback`;
  const timer = setTimeout(() => {
    const minutes = Math.max(1, Math.round(patience / 60_000));
    fail(
      new SignInError(
        `Nobody answered in the browser for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so nobody was signed in. ` +
          "Try again with: novitora login. A script takes its key from NOVITORA_API_KEY.",
        "sign_in_failed",
      ),
    );
  }, patience);
  const stop = () => fail(new Error("stopped"));
  signal.addEventListener("abort", stop, { once: true });

  const readLines = async () => {
    for await (const line of around.lines(until)) {
      const text = line.trim();
      if (!text) continue;
      const query = text.includes("?") ? text.slice(text.indexOf("?") + 1).replace(/#.*$/s, "") : text;
      if (take(new URLSearchParams(query))) return;
      tell("That is not the address where the browser ended. It begins with http://127.0.0.1 and holds a code.");
    }
  };
  try {
    signal.throwIfAborted();
    const page = server.pageFor(back, state, createHash("sha256").update(verifier).digest("base64url"));
    const opens = hasBrowser(around.env);
    tell(opens ? "Say yes in your browser. If no page opened, open this one:" : "Open this page in your browser:");
    show(page);
    tell(
      "Is the browser on another computer? It ends on a page that cannot be reached. Copy its address, paste it here and press Enter.",
    );
    if (opens) around.open(page);
    readLines().catch(() => {});
    return await server.exchange(await code, verifier, back);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    over.abort();
    door.close();
    door.closeAllConnections();
  }
};

// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import * as http from "node:http";
import * as https from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import * as tls from "node:tls";
import { SignInError } from "./errors.js";

// What is asked of the sign-in server. It is no part of the API, so the library has no call for it. The addresses come
// from the API itself, which names its server.

const LIMIT_MS = 15_000;
const TRIES = 3;
const LONGEST_ANSWER = 1_000_000;

type AgentOptions = https.AgentOptions & { proxyEnv?: NodeJS.ProcessEnv };
let secure: https.Agent | undefined;
let plain: http.Agent | undefined;
/** Through the proxy of the usual variables, and with the certificates of the system: many companies need both. */
const agentFor = (url: URL): http.Agent => {
  const usual: AgentOptions = { proxyEnv: process.env };
  if (url.protocol === "http:") {
    plain ??= new http.Agent(usual as http.AgentOptions);
    return plain;
  }
  if (!secure) {
    const ca = [...new Set([...tls.getCACertificates("default"), ...tls.getCACertificates("system")])];
    secure = new https.Agent({ ...usual, ca });
  }
  return secure;
};

interface Answer {
  status: number;
  body: Record<string, unknown>;
}
export type Send = (address: string, form?: Record<string, string>, signal?: AbortSignal) => Promise<Answer>;

/** One request. A redirect is not followed: it would take what is secret to wherever it leads. */
export const sendOnce: Send = (address, form, signal) =>
  new Promise((resolve, reject) => {
    const url = new URL(address);
    const body = form && new URLSearchParams(form).toString();
    const request = (url.protocol === "http:" ? http : https).request(url, {
      method: body === undefined ? "GET" : "POST",
      agent: agentFor(url),
      signal: AbortSignal.any([AbortSignal.timeout(LIMIT_MS), ...(signal ? [signal] : [])]),
      headers: {
        accept: "application/json",
        ...(body === undefined
          ? {}
          : { "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(body) }),
      },
    });
    request.on("error", reject);
    request.on("response", (message) => {
      let text = "";
      message.setEncoding("utf8").on("data", (chunk) => {
        text += chunk;
        if (text.length > LONGEST_ANSWER) message.destroy(new Error("the answer is too long"));
      });
      message.on("error", reject);
      message.on("end", () => {
        let read: unknown;
        try {
          read = JSON.parse(text);
        } catch {
          // An empty answer, or the page of a network in between: the status tells enough.
        }
        const isObject = typeof read === "object" && read !== null && !Array.isArray(read);
        resolve({ status: message.statusCode ?? 0, body: isObject ? (read as Answer["body"]) : {} });
      });
    });
    request.end(body);
  });

const reasonOf = (error: unknown): string => {
  const { name, code, message } = error as NodeJS.ErrnoException;
  return name === "TimeoutError" || code === "ABORT_ERR" ? "it did not answer in time" : (code ?? message);
};

/** Tries again while the server does not answer, or says that it did nothing. */
const sendAgain =
  (send: Send): Send =>
  async (address, form, signal) => {
    for (let tried = 1; ; tried++) {
      let reason: string;
      try {
        const answer = await send(address, form, signal);
        if (answer.status < 500 && answer.status !== 429) return answer;
        reason = `it answered ${answer.status}`;
      } catch (error) {
        reason = reasonOf(error);
      }
      if (tried === TRIES || signal?.aborted)
        throw new SignInError(
          `${new URL(address).host} could not be reached to sign in: ${reason}.`,
          "sign_in_unreachable",
        );
      await sleep(500 * tried, undefined, signal && { signal });
    }
  };

/** Without the slashes at its end. A regular expression would look at a long row of them again and again. */
export const withoutEnd = (address: string): string => {
  let end = address.length;
  while (address[end - 1] === "/") end--;
  return address.slice(0, end);
};

/** Encrypted, or on this very machine, as in a test. */
const isSafe = (address: unknown): address is string => {
  if (typeof address !== "string" || !URL.canParse(address)) return false;
  const { protocol, hostname, username } = new URL(address);
  const isHere = ["127.0.0.1", "[::1]", "localhost"].includes(hostname);
  return username === "" && (protocol === "https:" || (protocol === "http:" && isHere));
};

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  renewAt: number;
  endsAt: number;
}

/** The address of a file about this command: its id at every sign-in server, on every computer. */
const CLIENT_ID = "https://novitora.com/apps/novitora-cli.json";
/** Send files and start jobs; see them and the credits. */
const RIGHTS = "read run";

export class SignInServer {
  private constructor(
    private readonly send: Send,
    /** What the sign-in is for: our API, and nothing else takes it. */
    private readonly resource: string,
    readonly issuer: string,
    private readonly authorize: string,
    private readonly token: string,
    private readonly revocation: string | undefined,
    private readonly namesItself: boolean,
  ) {}

  /**
   * Asks the API which server signs people in for it, and that one for its addresses. `known` is the server that a
   * sign-in came from: what is secret in it goes to no other one. `signal` stops only these questions: what was begun
   * after them is brought to its end.
   */
  static async of(api: string, once: Send = sendOnce, known?: string, signal?: AbortSignal): Promise<SignInServer> {
    const send = sendAgain(once);
    const ask = (address: string) => send(address, undefined, signal);
    const none = () =>
      new SignInError(`${new URL(api).host} does not say where to sign in. Set NOVITORA_API_KEY.`, "sign_in_failed");
    const wrong = () =>
      new SignInError(
        `${new URL(api).host} is not the address that a sign-in is made for. Set NOVITORA_API_KEY.`,
        "sign_in_failed",
      );
    if (!isSafe(api)) throw wrong();
    // For an API below a path the path stands at the end, says RFC 9728.
    const { origin, pathname } = new URL(api);
    const about = await ask(`${origin}/.well-known/oauth-protected-resource${withoutEnd(pathname)}`);
    const { resource, authorization_servers: servers } = about.body;
    const issuer = Array.isArray(servers) ? (servers[0] as unknown) : undefined;
    if (about.status !== 200 || typeof resource !== "string" || !isSafe(issuer)) throw none();
    // One that names another API would get a sign-in that opens that one, and we would send it here.
    if (!URL.canParse(resource) || new URL(resource).href !== new URL(api).href) throw wrong();
    if (known !== undefined && issuer !== known)
      throw new SignInError(`${new URL(api).host} signs people in elsewhere now.`, "sign_in_ended");
    const base = new URL(issuer);
    const path = withoutEnd(base.pathname);
    const { status, body } = await ask(`${base.origin}/.well-known/oauth-authorization-server${path}`);
    const { authorization_endpoint: authorize, token_endpoint: token, revocation_endpoint: revocation } = body;
    if (status !== 200 || body.issuer !== issuer || !isSafe(authorize) || !isSafe(token)) throw none();
    const namesItself = body.authorization_response_iss_parameter_supported === true;
    return new SignInServer(
      send,
      resource,
      issuer,
      authorize,
      token,
      isSafe(revocation) ? revocation : undefined,
      namesItself,
    );
  }

  /** The page that asks the person. */
  pageFor(back: string, state: string, challenge: string): string {
    const page = new URL(this.authorize);
    const asked = {
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: back,
      scope: RIGHTS,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: this.resource,
    };
    for (const [name, value] of Object.entries(asked)) page.searchParams.set(name, value);
    return page.href;
  }

  /** Did this answer come from this server? One that names itself does so in each answer (RFC 9207). */
  isFrom(answer: URLSearchParams): boolean {
    return this.namesItself ? answer.get("iss") === this.issuer : [null, this.issuer].includes(answer.get("iss"));
  }

  private async ask(form: Record<string, string>, refused: string, code: SignInError["code"]): Promise<Tokens> {
    const asked = Date.now();
    const { status, body } = await this.send(this.token, { ...form, client_id: CLIENT_ID, resource: this.resource });
    const { access_token: accessToken, refresh_token: refreshToken, expires_in: seconds, error } = body;
    if (status !== 200 || typeof accessToken !== "string" || typeof refreshToken !== "string") {
      const why = typeof error === "string" ? ` (${error.slice(0, 60)})` : ` (status ${status})`;
      throw new SignInError(`${refused}${why}.`, code);
    }
    const life = (typeof seconds === "number" && seconds > 0 ? seconds : 600) * 1000;
    // Early enough for a long upload, and not at every call when a token lives only for minutes.
    return { accessToken, refreshToken, renewAt: asked + Math.max(life - 600_000, life / 2), endsAt: asked + life };
  }

  exchange(code: string, verifier: string, back: string): Promise<Tokens> {
    return this.ask(
      { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: back },
      "Nobody was signed in: the sign-in server did not take the answer of the browser",
      "sign_in_failed",
    );
  }

  renew(refreshToken: string): Promise<Tokens> {
    return this.ask(
      { grant_type: "refresh_token", refresh_token: refreshToken },
      "Your sign-in has ended",
      "sign_in_ended",
    );
  }

  /** Ends a sign-in. An access token is refused there, so it goes by the other one. */
  async end(refreshToken: string): Promise<void> {
    if (!this.revocation) throw new SignInError("The sign-in server cannot end a sign-in.", "sign_in_failed");
    const form = { token: refreshToken, token_type_hint: "refresh_token", client_id: CLIENT_ID };
    const { status } = await this.send(this.revocation, form);
    // 400 is the answer for one that has ended already.
    if (status !== 200 && status !== 400)
      throw new SignInError(`The sign-in server answered ${status}.`, "sign_in_failed");
  }
}

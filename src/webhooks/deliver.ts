// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHmac } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import { oneLine, plain, quotable } from "../inputs.js";
import type { Event } from "./events.js";
import { lookupNear } from "./near.js";

// One call to a program nearby, made as our server makes it: the same headers and time limit, and no redirects.

const TIMEOUT_MS = 15_000;
const MOST_BYTES = 16 * 1024;
const MOST_SHOWN = 200;
/** What our server waits after the first try. */
const FIRST_PAUSE_SECONDS = 5;
const LONGEST_PAUSE_SECONDS = 12 * 60 * 60;

/** What the program did with a call. */
export interface Outcome {
  /** Null without an answer. */
  status: number | null;
  /** The answer and how long it took, and after an error what the program said and what our server would do now. */
  text: string;
}

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  ms: number;
}

/** The headers of Standard Webhooks. The time is this computer's: the program that checks it has the same clock. */
const signed = (id: string, body: string, secret: string): Record<string, string> => {
  const seconds = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const signature = createHmac("sha256", key).update(`${id}.${seconds}.${body}`).digest("base64");
  return { "webhook-id": id, "webhook-timestamp": seconds, "webhook-signature": `v1,${signature}` };
};

const post = (url: URL, headers: Record<string, string>, body: string, signal: AbortSignal): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const began = performance.now();
    const options: https.RequestOptions = {
      method: "POST",
      headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
      lookup: lookupNear,
      // One of its own: the shared one may send everything through a proxy.
      agent: false,
      signal,
    };
    // The certificate of a program on this computer is one that its developer made, and nobody is in between.
    if (/^(.+\.)?localhost$|^127(\.\d+){3}$|^\[::1\]$/i.test(url.hostname)) options.rejectUnauthorized = false;
    const request = (url.protocol === "https:" ? https : http).request(url, options, (message) => {
      const ms = Math.round(performance.now() - began);
      const { statusCode: status = 0, headers: received } = message;
      const chunks: Buffer[] = [];
      let size = 0;
      const end = () => {
        resolve({ status, headers: received, body: Buffer.concat(chunks).toString("utf8"), ms });
        message.destroy();
      };
      message.on("error", end);
      if (status >= 200 && status < 300) return end();
      message.on("end", end);
      message.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= MOST_BYTES) end();
      });
    });
    request.on("error", reject);
    request.end(body);
  });

const LETTERS: Record<string, string> = { lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " ", amp: "&" };

/** The first line of what a program said that a person can read: of a page its first words, of JSON all in one line. */
export const firstLine = (type: string, body: string): string => {
  let text = body;
  if (/html/i.test(type)) {
    text = text
      .replace(/<(head|style|script)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<[^>]*>/g, "\n")
      .replace(/&(lt|gt|quot|#39|nbsp|amp);/g, (_, name: string) => LETTERS[name] as string);
  } else if (/json/i.test(type)) {
    try {
      text = JSON.stringify(JSON.parse(text));
    } catch {
      // Shown as it is.
    }
  } else if (type && !/^\s*text\//i.test(type)) return "";
  const line = text.split(/[\r\n]+/).find((one) => one.trim() !== "") ?? "";
  const plain = oneLine(line).trim();
  return plain.length > MOST_SHOWN ? `${plain.slice(0, MOST_SHOWN)}…` : plain;
};

/** What our server waits before its next try: longer when the program asks for it with 429 or 503. */
const pauseSeconds = (status: number, asked: string | undefined): number => {
  if (![429, 503].includes(status) || !asked) return FIRST_PAUSE_SECONDS;
  const seconds = /^\d+$/.test(asked) ? Number(asked) : Math.ceil((Date.parse(asked) - Date.now()) / 1000);
  return Math.min(Math.max(seconds || 0, FIRST_PAUSE_SECONDS), LONGEST_PAUSE_SECONDS);
};

const inWords = (seconds: number): string =>
  seconds < 120
    ? `${seconds} s`
    : seconds < 7200
      ? `${Math.round(seconds / 60)} min`
      : `${Math.round(seconds / 3600)} h`;

const again = (seconds: number): string => `   Novitora would try again after ${inWords(seconds)}`;

const describe = ({ status, headers, body, ms }: Answer): string => {
  const answer = `${status} in ${ms} ms`;
  if (status >= 200 && status < 300) return answer;
  const said = firstLine(String(headers["content-type"] ?? ""), body);
  const parts = [answer];
  if (status >= 300 && status < 400) {
    const { location } = headers;
    parts.push(
      `it leads to ${location ? oneLine(quotable(location)) : "another address"}, and redirects are not followed`,
    );
  } else if (said) parts.push(`your server says: ${said}`);
  const next =
    status === 410
      ? "   Novitora would not call this address again"
      : again(pauseSeconds(status, headers["retry-after"]));
  return parts.join("   ") + next;
};

const whyNot = (error: unknown, url: URL): string => {
  const { code } = error as { code?: string };
  if (code === "ECONNREFUSED") return `nothing listens at ${url.host}`;
  if (code === "ECONNRESET") return "the connection broke off";
  return error instanceof Error && error.message ? oneLine(error.message) : "the connection failed";
};

/** Hands an event to a program, once. Rejects only when `signal` stops it. */
export const deliver = async (
  event: Event,
  { url, secret, signal }: { url: URL; secret: string; signal: AbortSignal },
): Promise<Outcome> => {
  const body = JSON.stringify(event);
  const headers = {
    "content-type": "application/json",
    "user-agent": "Novitora-Webhooks/1.0",
    ...signed(event.id, body, secret),
  };
  const clock = new AbortController();
  const timer = setTimeout(() => clock.abort(), TIMEOUT_MS);
  const stop = () => clock.abort();
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    const answer = await post(url, headers, body, clock.signal);
    signal.throwIfAborted();
    return { status: answer.status, text: describe(answer) };
  } catch (error) {
    signal.throwIfAborted();
    const why = clock.signal.aborted ? `within ${TIMEOUT_MS / 1000} seconds` : `(${whyNot(error, url)})`;
    return { status: null, text: `no answer ${why}${again(FIRST_PAUSE_SECONDS)}` };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
};

const pad = (value: number): string => String(value).padStart(2, "0");

/** `16:02:11  job.succeeded  job_8ZkQ2v  200 in 41 ms` */
export const lineOf = (event: Event, { text }: Outcome): string => {
  const now = new Date();
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join(":");
  return `${oneLine(plain(`${time}  ${event.type.padEnd(14)}  ${event.data.id}  ${text}`))}\n`;
};

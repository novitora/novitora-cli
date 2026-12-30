// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deliver, firstLine } from "../src/webhooks/deliver.js";
import type { Event } from "../src/webhooks/events.js";

// One call to a program on this computer, and what is said about its answer.

const SECRET = `whsec_${Buffer.from("a secret for tests").toString("base64")}`;
const event = { id: "evt_1", type: "job.succeeded", data: { id: "job_1", note: "ä" } } as unknown as Event;
const { signal } = new AbortController();
let server: Server;
let url: URL;
let answer: (request: IncomingMessage, response: ServerResponse, body: string) => void;
const calls: { method: string | undefined; headers: IncomingMessage["headers"]; body: string }[] = [];
beforeEach(async () => {
  calls.length = 0;
  server = createServer(async (request, response) => {
    const pieces: Buffer[] = [];
    for await (const one of request) pieces.push(one as Buffer);
    const body = Buffer.concat(pieces).toString("utf8");
    calls.push({ method: request.method, headers: request.headers, body });
    answer(request, response, body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`);
});
afterEach(async () => {
  vi.useRealTimers();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
/** What is said, without how long it took. */
const said = async (status: number, headers: Record<string, string> = {}, body = "") => {
  answer = (_, response) => response.writeHead(status, headers).end(body);
  const { status: got, text } = await deliver(event, { url, secret: SECRET, signal });
  expect(got).toBe(status);
  return text.replace(/in \d+ ms/, "in N ms");
};

describe("a call to a program nearby", () => {
  it("is the one that our server makes", async () => {
    expect(await said(200, {}, "ok")).toBe("200 in N ms");
    const [call] = calls;
    const body = JSON.stringify(event);
    expect(call).toMatchObject({ method: "POST", body });
    const time = String(call?.headers["webhook-timestamp"]);
    expect(Math.abs(Number(time) - Date.now() / 1000)).toBeLessThan(5);
    const key = Buffer.from("a secret for tests");
    expect(call?.headers).toMatchObject({
      "content-type": "application/json",
      "user-agent": "Novitora-Webhooks/1.0",
      "content-length": String(Buffer.byteLength(body)),
      "webhook-id": "evt_1",
      "webhook-signature": `v1,${createHmac("sha256", key).update(`evt_1.${time}.${body}`).digest("base64")}`,
    });
  });

  it("is told by its answer: what the program says, and when the next try would come", async () => {
    const next = (text: string) => `   Novitora would try again after ${text}`;
    expect(await said(204)).toBe("204 in N ms");
    expect(await said(299, {}, "nobody needs it")).toBe("299 in N ms");
    expect(await said(500)).toBe(`500 in N ms${next("5 s")}`);
    expect(await said(400, { "content-type": "text/plain" }, "\n no \n more")).toBe(
      `400 in N ms   your server says: no${next("5 s")}`,
    );
    expect(await said(410)).toBe("410 in N ms   Novitora would not call this address again");
    const leads = (where: string) => `it leads to ${where}, and redirects are not followed${next("5 s")}`;
    expect(await said(300, { location: "/a" }, "x")).toBe(`300 in N ms   ${leads("/a")}`);
    expect(await said(399)).toBe(`399 in N ms   ${leads("another address")}`);
    expect(calls).toHaveLength(7);
  });

  it.each([
    [429, "0", "5 s"],
    [429, "119", "119 s"],
    [503, "120", "2 min"],
    [503, "7199", "120 min"],
    [503, "7200", "2 h"],
    [429, "999999", "12 h"],
    [429, "soon", "5 s"],
    [429, "9 9", "5 s"],
    [500, "600", "5 s"],
  ])("after a %i with the pause %s it is tried again after %s", async (status, pause, words) => {
    expect(await said(status, { "retry-after": pause })).toBe(
      `${status} in N ms   Novitora would try again after ${words}`,
    );
  });

  it("can name the time of the next try", async () => {
    const at = new Date(Date.now() + 600_000).toUTCString();
    expect(await said(503, { "retry-after": at })).toMatch(/after 10 min$/);
  });

  it("reads no more of an answer than it shows, and says when there is none", async () => {
    answer = (_, response) => {
      // It never ends.
      response.writeHead(500, { "content-type": "text/plain" }).write("a".repeat(16 * 1024));
    };
    const long = await deliver(event, { url, secret: SECRET, signal });
    expect(long.text).toContain(`your server says: ${"a".repeat(200)}…   Novitora`);
    answer = (request) => request.socket.destroy();
    expect(await deliver(event, { url, secret: SECRET, signal })).toEqual({
      status: null,
      text: "no answer (the connection broke off)   Novitora would try again after 5 s",
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    answer = () => vi.advanceTimersByTime(15_000);
    expect((await deliver(event, { url, secret: SECRET, signal })).text).toBe(
      "no answer within 15 seconds   Novitora would try again after 5 s",
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says when nothing listens", async () => {
    await new Promise((resolve) => server.close(resolve));
    expect((await deliver(event, { url, secret: SECRET, signal })).text).toBe(
      `no answer (nothing listens at ${url.host})   Novitora would try again after 5 s`,
    );
  });

  it("ends when somebody stops it, before or while it waits", async () => {
    await expect(deliver(event, { url, secret: SECRET, signal: AbortSignal.abort() })).rejects.toThrow("abort");
    expect(calls).toHaveLength(0);
    const stop = new AbortController();
    answer = () => stop.abort();
    await expect(deliver(event, { url, secret: SECRET, signal: stop.signal })).rejects.toThrow("abort");
  });
});

it("the first line that a person can read", () => {
  const html =
    "<head>\n<title>x</title></head><STYLE>a{}</STYLE><p> </p><b>a &lt;b&gt; &quot;c&quot; &#39;d&#39;&nbsp;&amp;lt;</b>";
  expect(firstLine("text/html", html)).toBe(`a <b> "c" 'd' &lt;`);
  expect(firstLine("application/json", '{\n "a": 1\n}')).toBe('{"a":1}');
  expect(firstLine("application/json", "{ no")).toBe("{ no");
  expect(firstLine(" text/plain", "\r\n\n  two words  \r\nx")).toBe("two words");
  expect(firstLine("image/png", "abc")).toBe("");
  expect(firstLine("image/x-text/", "abc")).toBe("");
  expect(firstLine("", "abc")).toBe("abc");
  expect(firstLine("", " \n ")).toBe("");
  expect(firstLine("", "a".repeat(200))).toBe("a".repeat(200));
  expect(firstLine("", "a".repeat(201))).toBe(`${"a".repeat(200)}…`);
});

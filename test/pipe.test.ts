// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import type { Download } from "@novitora/sdk/node";
import { describe, expect, it } from "vitest";
import { type Ends, PipedFile, sendOn } from "../src/pipe.js";

// Both ends of a pipe, without a program at the other side.

const bytes = (text: string) => new Uint8Array(Buffer.from(text));
const endsOf = (pieces: string[], more: Partial<Ends> = {}): Ends => ({
  stdinBytes: async function* () {
    for (const one of pieces) yield bytes(one);
  },
  stdoutBytes: async () => {},
  isTerminal: { stdin: false, stdout: false },
  ...more,
});
const { signal } = new AbortController();

describe("what comes through the pipe", () => {
  it("lies on the disk for this user alone, and is gone at the end", async () => {
    const listeners = process.listenerCount("exit");
    const pipe = new PipedFile(endsOf(["ab", "cd"]));
    expect(() => pipe.path).toThrow("The pipe was not read yet.");
    pipe.take();
    await pipe.read(4, signal);
    expect(await readFile(pipe.path, "utf8")).toBe("abcd");
    if (process.platform !== "win32") expect((await stat(pipe.path)).mode & 0o777).toBe(0o600);
    expect(process.listenerCount("exit")).toBe(listeners + 1);
    const { path } = pipe;
    await pipe.remove();
    expect({ isThere: existsSync(dirname(path)), listeners: process.listenerCount("exit") }).toEqual({
      isThere: false,
      listeners,
    });
  });

  it("is gone too when the program ends at once", async () => {
    const pipe = new PipedFile(endsOf(["ab"]));
    pipe.take();
    await pipe.read(null, signal);
    const { path } = pipe;
    (process.listeners("exit").at(-1) as () => void)();
    expect(existsSync(dirname(path))).toBe(false);
    await pipe.remove();
  });

  it("is read no further than the tool takes, and not at all when nobody asked for it", async () => {
    const big = new PipedFile(endsOf(["ab", "cde"]));
    big.take();
    await expect(big.read(4, signal)).rejects.toThrow(
      "More than 4 bytes came through the pipe, and the tool takes no bigger file.",
    );
    await big.remove();
    const none = new PipedFile(endsOf(["ab"]));
    await none.read(1, signal);
    expect(() => none.path).toThrow();
    const stop = new AbortController();
    const stdin = new Readable({ read: () => {} });
    stdin.push("a");
    const endless = new PipedFile(endsOf([], { stdinBytes: () => stdin }));
    endless.take();
    const reading = endless.read(null, stop.signal);
    stop.abort();
    await expect(reading).rejects.toThrow("abort");
    await endless.remove();
  });
});

describe("what goes into the pipe", () => {
  /** What the reader got, and how many pieces were taken from the download. */
  const sentOn = async (pieces: Uint8Array[], isShown: boolean, onBytes: () => void = () => {}) => {
    const got: Uint8Array[] = [];
    let taken = 0;
    const stream = (async function* () {
      for (const one of pieces) {
        taken++;
        yield one;
      }
    })();
    const stdoutBytes = async (one: Uint8Array) => {
      onBytes();
      got.push(one);
    };
    const ends = endsOf([], { stdoutBytes, isTerminal: { stdin: false, stdout: isShown } });
    const error = await sendOn({ stream } as unknown as Download, ends, signal).catch((reason) => reason);
    return { got: Buffer.concat(got), taken, error };
  };

  it("is each byte as it came, and what a terminal would obey is shown and not done", async () => {
    const raw = Buffer.from("ä\u0000\u001b[2J\r\n\tö");
    const pieces = [raw.subarray(0, 1), raw.subarray(1)];
    expect(await sentOn(pieces, false)).toEqual({ got: raw, taken: 2, error: undefined });
    const text = Buffer.from("ä\u001b[2J\r\n\tö");
    // A letter that came in two pieces, and one that never came whole.
    const shown = await sentOn([text.subarray(0, 1), text.subarray(1), text.subarray(0, 1)], true);
    expect(shown.got.toString()).toBe("ä\uFFFD[2J\r\n\tö\uFFFD");
    const refused = await sentOn([Buffer.from("a"), raw], true);
    expect(refused.error.message).toContain("The result is no text, so it is not shown here.");
    expect(refused.got.toString()).toBe("a");
  });

  it("ends quietly when the reader has what it wanted, and only then", async () => {
    const pieces = [bytes("a"), bytes("b"), bytes("c")];
    const failWith = (more: object) => () => {
      throw Object.assign(new Error("no"), more);
    };
    for (const code of ["EPIPE", "ERR_STREAM_DESTROYED"])
      expect(await sentOn(pieces, false, failWith({ code }))).toMatchObject({ taken: 1, error: undefined });
    for (const more of [{ code: "EIO" }, {}])
      expect((await sentOn(pieces, false, failWith(more))).error).toMatchObject({ message: "no", ...more });
  });

  it("does not wait for a reader that has stopped once Ctrl-C comes", async () => {
    const stop = new AbortController();
    const stream = (async function* () {
      yield bytes("a");
    })();
    const ends = endsOf([], { stdoutBytes: () => new Promise(() => {}) });
    const sending = sendOn({ stream } as unknown as Download, ends, stop.signal);
    stop.abort(new Error("stopped"));
    await expect(sending).rejects.toThrow("stopped");
  });
});

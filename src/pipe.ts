// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createWriteStream, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type Download, NovitoraError } from "@novitora/sdk/node";
import { UsageError } from "./inputs.js";

/** Both ends of the pipes that this program stands between. */
export interface Ends {
  stdinBytes: () => AsyncIterable<Uint8Array>;
  /** Done when the reader has taken them, so that a slow one is waited for. */
  stdoutBytes: (bytes: Uint8Array) => Promise<void>;
  /** True where a person sits in place of a pipe. */
  isTerminal: { stdin: boolean; stdout: boolean };
}

/**
 * What comes through the pipe, as a file on the disk: its bytes are counted, named and perhaps sent twice, and a big one
 * does not fit into the memory. Only this user can read it, and it is gone when the command ends.
 */
export class PipedFile {
  private folder: string | undefined;
  private isTaken = false;
  /** A second Ctrl-C ends the program at once, and then nothing waits. */
  private readonly removeNow = () => {
    if (this.folder) rmSync(this.folder, { recursive: true, force: true });
  };

  constructor(private readonly ends: Ends) {}

  /** It can be read once, so only one thing can stand for it. */
  take(): void {
    if (this.isTaken) throw new UsageError("Only one thing can come through the pipe, so - can stand only once.");
    if (this.ends.isTerminal.stdin)
      throw new UsageError("- reads a pipe, and there is none. Such as: cat report.docx | novitora convert - …");
    this.isTaken = true;
  }

  get path(): string {
    if (!this.folder) throw new Error("The pipe was not read yet.");
    return join(this.folder, "file");
  }

  /** Reads it to its end. A pipe can have none, so it stops where the tool would refuse the file. */
  async read(most: number | null, signal: AbortSignal): Promise<void> {
    if (!this.isTaken) return;
    this.folder = await mkdtemp(join(tmpdir(), "novitora-"));
    process.once("exit", this.removeNow);
    let size = 0;
    const count = new Transform({
      transform(chunk: Uint8Array, _, next) {
        size += chunk.length;
        if (most !== null && size > most)
          next(new UsageError(`More than ${most} bytes came through the pipe, and the tool takes no bigger file.`));
        else next(null, chunk);
      },
    });
    await pipeline(this.ends.stdinBytes(), count, createWriteStream(this.path, { mode: 0o600 }), { signal });
    if (size === 0) throw new UsageError("Nothing came through the pipe. Did the command before it fail?");
  }

  async remove(): Promise<void> {
    if (this.folder) await rm(this.folder, { recursive: true, force: true });
    process.off("exit", this.removeNow);
  }
}

/** Writes a result into the pipe. What a terminal would take for a command to itself does not get there as one. */
export const sendOn = async (
  download: Download,
  { stdoutBytes, isTerminal }: Ends,
  signal: AbortSignal,
): Promise<void> => {
  const stopped = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  // Heard only while something is written.
  stopped.catch(() => {});
  /** False when the reader has what it wanted: `novitora … --out - | head`. */
  const write = async (bytes: Uint8Array): Promise<boolean> => {
    try {
      // A reader that has stopped to read, such as a pager, does not keep us from stopping.
      await Promise.race([stdoutBytes(bytes), stopped]);
      return true;
    } catch (error) {
      if (["EPIPE", "ERR_STREAM_DESTROYED"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      throw error;
    }
  };
  const text = new TextDecoder();
  /** Without bytes: what is left of a letter that came in pieces. */
  const shown = (bytes?: Uint8Array): Uint8Array =>
    Buffer.from(text.decode(bytes, { stream: bytes !== undefined }).replace(/(?![\n\r\t])\p{Cc}/gu, "\uFFFD"));
  // Leaving the loop early ends the download too.
  for await (const bytes of download.stream) {
    if (isTerminal.stdout && bytes.includes(0))
      throw new NovitoraError("The result is no text, so it is not shown here. Pipe it on, or give --out a file.");
    if (!(await write(isTerminal.stdout ? shown(bytes) : bytes))) return;
  }
  if (isTerminal.stdout) await write(shown());
};

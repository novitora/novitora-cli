// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { packed } from "../packed.js";

// The keychain of the system: macOS, Windows, and the Secret Service of a Linux desktop. Each call is a program of its
// own, because a keychain can hang for good (no desktop, a dialog that nobody sees), and only a program can be ended.
// What is secret goes through pipes. On a command line everybody on the machine could read it.

/** `check` is `get` for whoever can go on without the answer, so nobody has to wait for it. */
export type Ask = "set" | "get" | "check" | "delete";
/** Gives what `get` found, or null when there is nothing. Throws when the keychain does not do it. */
export type Keychain = (ask: Ask, account: string, value?: string) => Promise<string | null>;

const SERVICE = "novitora";
/** After this long a keychain counts as not there. `get` waits longer: a person may have to unlock it. */
const USUAL_MS = 3000;
const GET_MS = 20_000;
/** What `security` answers when there is no such entry. */
const NOT_FOUND = 44;

export interface Program {
  file: string;
  args: string[];
  input: string;
}

/** The keychain was ended before it answered, so nobody knows what it still did. */
export class NoAnswerError extends Error {}

/** Runs a program with `input`, and ends it when it takes longer than `limit` milliseconds. */
export const runProgram = ({ file, args, input }: Program, limit: number): Promise<{ code: number; out: string }> =>
  new Promise((resolve, reject) => {
    // The key of the environment is none of its business.
    const { NOVITORA_API_KEY: _, ...env } = process.env;
    const child = spawn(file, args, { env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      // Without its pipes nothing holds this program back, even when the system cannot end the other one.
      child.stdout.destroy();
      child.stdin.destroy();
      child.unref();
      reject(new NoAnswerError(`it did not answer within ${Math.round(limit / 1000)} seconds`));
    }, limit);
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (text) => {
      out += text;
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(new Error(error.code === "ENOENT" ? "this system has none" : `it could not be asked (${error.code})`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out });
    });
    // It may end without reading.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });

/**
 * On macOS the system's own `security`. An entry is open to the program that made it, and Node.js is another program
 * after each update: then macOS would ask with a dialog, and a script would hang.
 */
const onMac = async (ask: Ask, account: string, value: string, limit: number): Promise<string | null> => {
  const entry = ["-s", SERVICE, "-a", account];
  if (ask === "set") {
    const line = ["add-generic-password", "-U", ...entry, "-l", "Novitora", "-w", value].join(" ");
    // It ends with 0 whatever became of the line, so whoever sets one reads it back.
    await runProgram({ file: "/usr/bin/security", args: ["-i"], input: `${line}\n` }, limit);
    return null;
  }
  const args = ask !== "delete" ? ["find-generic-password", ...entry, "-w"] : ["delete-generic-password", ...entry];
  const { code, out } = await runProgram({ file: "/usr/bin/security", args, input: "" }, limit);
  if (code === NOT_FOUND) return null;
  if (code !== 0) throw new Error("it is locked, or it refused");
  return ask === "delete" ? null : out.trim();
};

const elsewhere = async (ask: Ask, account: string, value: string, limit: number): Promise<string | null> => {
  const args = [packed()?.asKeychain ?? fileURLToPath(new URL("./keychain-program.js", import.meta.url))];
  const input = JSON.stringify({ ask, service: SERVICE, account, value });
  const { code, out } = await runProgram({ file: process.execPath, args, input }, limit);
  if (code !== 0) throw new Error("this system has none that can be reached");
  return (JSON.parse(out) as { value: string | null }).value;
};

/** `slow` is called when reading takes so long that somebody would wonder. */
export const systemKeychain =
  (slow: () => void): Keychain =>
  async (ask, account, value = "") => {
    const timer = ask === "get" ? setTimeout(slow, USUAL_MS) : undefined;
    try {
      const limit = ask === "get" ? GET_MS : USUAL_MS;
      return await (process.platform === "darwin" ? onMac : elsewhere)(ask, account, value, limit);
    } finally {
      clearTimeout(timer);
    }
  };

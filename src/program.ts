// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { mkdir, stat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import {
  APIError,
  type ClientOptions,
  Conversion,
  ConversionFailedError,
  type ConversionOptions,
  JobTimeoutError,
  Novitora,
  NovitoraError,
  type PendingJob,
} from "@novitora/sdk";
import { Command, CommanderError, InvalidArgumentError, Option } from "commander";
import { glob, isDynamicPattern } from "tinyglobby";
import { VERSION } from "./version.js";

/** Exit codes: 0 every file converted, 1 something failed, 2 the command line was wrong. */
export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface RunOptions {
  /** Extra client options, for tests (a fake `fetch`) or a custom base URL. */
  client?: ClientOptions;
  io?: Io;
  env?: Record<string, string | undefined>;
  cwd?: string;
}

interface GlobalFlags {
  apiKey?: string;
  baseUrl?: string;
}

interface ConvertFlags {
  to?: string;
  from?: string;
  out?: string;
  option: string[];
  overwrite?: boolean;
  json?: boolean;
  wait: boolean;
  concurrency: number;
  maxWait: number;
  signedUrl?: string;
  url: string[];
}

interface FileResult {
  input: string;
  output?: string;
  fileId?: string;
  status: "completed" | "processing" | "failed";
  downloadLink?: string;
  notice?: { code: string; message: string };
  error?: string;
  requestId?: string;
}

class UsageError extends Error {}

const positiveInt = (value: string): number => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("must be a whole number of 1 or more.");
  return n;
};

const positiveSeconds = (value: string): number => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new InvalidArgumentError("must be a number of seconds above 0.");
  return n;
};

const collect = (value: string, previous: string[]): string[] => [...previous, value];

/** `--option dpi=300 --option stripMetadata=true` → `{ dpi: "300", stripMetadata: "true" }`. */
export const parseOptions = (pairs: string[]): ConversionOptions => {
  const options: Record<string, string> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq < 1) throw new UsageError(`--option "${pair}" is not key=value, for example --option dpi=300.`);
    options[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  // The API reads every multipart field as text, so strings are what goes on the wire either way.
  return options as unknown as ConversionOptions;
};

const describe = (error: unknown): { message: string; requestId?: string } => {
  if (error instanceof APIError) return { message: error.message, requestId: error.requestId };
  if (error instanceof ConversionFailedError) return { message: error.message };
  if (error instanceof JobTimeoutError) return { message: error.message };
  if (error instanceof Error) return { message: error.message };
  return { message: String(error) };
};

const isDirectory = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
};

const exists = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

const isFile = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
};

/** Expands globs (so `docs/*.docx` works on Windows and inside the GitHub Action) and keeps plain paths. */
export const expandInputs = async (patterns: string[], cwd: string): Promise<string[]> => {
  const files: string[] = [];
  for (const pattern of patterns) {
    if (isDynamicPattern(pattern) && !(await isFile(resolve(cwd, pattern)))) {
      const matches = await glob(pattern, { cwd, onlyFiles: true, dot: false, expandDirectories: false });
      if (matches.length === 0) throw new UsageError(`No files match "${pattern}".`);
      files.push(...matches.sort());
    } else {
      files.push(pattern);
    }
  }
  return [...new Set(files.map((file) => resolve(cwd, file)))];
};

/**
 * Where each input's result goes. Next to the input by default; with `--out`, inside that folder, or at
 * that exact path when there is one input and `--out` is not an existing folder or a path ending in `/`.
 * The extension is the one the API gives the result (a multi-page PDF to PNG comes back as `.zip`).
 */
const outputPathFor = (input: string, apiFileName: string, to: string | undefined, outDir: string | undefined) => {
  const ext = extname(apiFileName) || (to ? `.${to}` : "");
  const stem = basename(input, extname(input));
  return join(outDir ?? dirname(input), `${stem}${ext}`);
};

/** A fetched file has no local name, so its result takes the API's bare file name, in `--out` or the current folder. */
const fetchedPathFor = (answer: Conversion, folder: string): string => {
  const name = basename(answer.fileName);
  if (name === "" || name === "." || name === "..") {
    throw new NovitoraError(`The API gave no usable file name for ${answer.fileId}; pass --out <file>.`);
  }
  return join(folder, name);
};

const runPool = async <T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> => {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await worker(item);
    }
  });
  await Promise.all(lanes);
};

const clientFor = (flags: GlobalFlags, run: RunOptions, needsKey: boolean): Novitora => {
  const apiKey = needsKey ? (flags.apiKey ?? run.env?.NOVITORA_API_KEY) : undefined;
  if (needsKey && !apiKey?.trim()) {
    throw new UsageError(
      "No API key: set NOVITORA_API_KEY (or pass --api-key). Create a key at https://novitora.com/account/api-keys.",
    );
  }
  return new Novitora({
    apiKey: needsKey ? apiKey?.trim() || null : null,
    baseURL: flags.baseUrl ?? run.env?.NOVITORA_BASE_URL ?? undefined,
    ...run.client,
  });
};

/** Strips userinfo, query string and fragment before printing a `--url` address so tokens never reach logs. */
const redactAddress = (address: string): string => {
  try {
    const url = new URL(address);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "<address>";
  }
};

/** Checks a `--url` before anything is sent: it must be https and say its format unless `--from` or a signed URL does. */
const checkAddress = (address: string, flags: ConvertFlags): void => {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new UsageError("--url value is not an address; pass it as https://...");
  }
  if (url.protocol !== "https:") {
    throw new UsageError(`--url must be an https:// address, not ${url.protocol}`);
  }
  if (!flags.from && !flags.signedUrl && !extname(url.pathname).slice(1)) {
    throw new UsageError(`Cannot tell the format of ${redactAddress(address)}: pass --from, such as --from pdf.`);
  }
};

const convertCommand = async (
  patterns: string[],
  flags: ConvertFlags,
  global: GlobalFlags,
  run: RunOptions,
  io: Io,
) => {
  const cwd = run.cwd ?? process.cwd();
  if (patterns.length === 0 && flags.url.length === 0) {
    throw new UsageError("Pass the files to convert, or --url with the address of one.");
  }
  if (!flags.to && !flags.signedUrl) throw new UsageError("Pass --to, the format to convert to, such as --to pdf.");
  const options = parseOptions(flags.option);
  const files = await expandInputs(patterns, cwd);
  for (const input of files) {
    if (!(await exists(input))) throw new UsageError(`No file at ${input}.`);
  }
  for (const address of flags.url) checkAddress(address, flags);
  const addresses = new Set(flags.url);
  const inputs = [...files, ...addresses];

  let outDir: string | undefined;
  let outFile: string | undefined;
  if (flags.out) {
    const out = resolve(cwd, flags.out);
    const pointsAtFolder = /[\\/]$/.test(flags.out) || (await isDirectory(out)) || inputs.length > 1;
    if (pointsAtFolder) outDir = out;
    else outFile = out;
    await mkdir(outDir ?? dirname(out), { recursive: true });
  }

  const client = clientFor(global, run, !flags.signedUrl);
  const results = new Map<string, FileResult>();
  const claimed = new Set<string>();

  await runPool(inputs, flags.concurrency, async (input) => {
    const shown = addresses.has(input) ? redactAddress(input) : input;
    const result: FileResult = { input: shown, status: "failed" };
    results.set(input, result);
    // Set once the job has run: every later failure names it, since its result can still be fetched for as long as
    // it is kept and running the input again would convert it twice.
    let keep = "";
    try {
      if (!flags.overwrite && outFile && (await exists(outFile))) {
        throw new NovitoraError(`${outFile} exists; pass --overwrite to replace it.`);
      }
      const source = addresses.has(input) ? { fileUrl: input } : { file: input };
      const params = flags.signedUrl
        ? { ...source, signedUrl: flags.signedUrl }
        : { ...source, to: flags.to as string, ...(flags.from ? { from: flags.from } : {}) };
      // Started without waiting, so the job's id is known before any status check can fail.
      let answer: Conversion | PendingJob = await client.convert({ ...params, options, wait: false });
      result.fileId = answer.fileId;
      result.requestId = answer.requestId;
      if (answer.notice) result.notice = { code: answer.notice.code, message: answer.notice.message };
      keep = ` The result is job ${answer.fileId}; save it with \`novitora jobs wait ${answer.fileId} --out <file>\`.`;
      if (!(answer instanceof Conversion)) {
        if (!flags.wait) {
          result.status = "processing";
          if (!flags.json) io.stdout(`${answer.fileId}\n`);
          io.stderr(
            `novitora: ${shown}: still processing as ${answer.fileId}; run \`novitora jobs wait ${answer.fileId}\`.\n`,
          );
          return;
        }
        answer = await client.jobs.wait(answer.fileId, {
          maxWait: flags.maxWait * 1000,
          statusUrl: answer.statusUrl,
          notice: answer.notice,
        });
      }
      const output =
        outFile ??
        (addresses.has(input)
          ? fetchedPathFor(answer, outDir ?? cwd)
          : outputPathFor(input, answer.fileName, flags.to, outDir));
      if (claimed.has(output)) throw new NovitoraError(`Another input already writes ${output}.`);
      claimed.add(output);
      if (!flags.overwrite && (await exists(output))) {
        throw new NovitoraError(`${output} exists; pass --overwrite to replace it.`);
      }
      await answer.saveTo(output);
      Object.assign(result, { status: "completed", output, downloadLink: answer.downloadLink });
      if (answer.notice) io.stderr(`novitora: ${shown}: warning: ${answer.notice.message}\n`);
      if (!flags.json) io.stdout(`${output}\n`);
    } catch (error) {
      const { message: described, requestId } = describe(error);
      // A job that failed has no result to fetch.
      const message = error instanceof ConversionFailedError ? described : `${described}${keep}`;
      result.error = message;
      if (requestId) result.requestId = requestId;
      io.stderr(`novitora: ${shown}: ${message}${requestId ? ` (request ${requestId})` : ""}\n`);
    }
  });

  const ordered = inputs.map((input) => results.get(input) as FileResult);
  if (flags.json) {
    io.stdout(`${JSON.stringify(ordered, null, 2)}\n`);
  }
  return ordered.some((r) => r.status === "failed") ? EXIT_FAILED : EXIT_OK;
};

export const buildProgram = (run: RunOptions = {}): { program: Command; exitCode: () => number } => {
  const io: Io = run.io ?? {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
  let exitCode = EXIT_OK;
  const program = new Command();
  program
    .name("novitora")
    .description("Convert files with the Novitora API: documents, images, audio, video and more.")
    .version(VERSION, "-v, --version")
    .addOption(
      new Option(
        "--api-key <key>",
        "API key; prefer the NOVITORA_API_KEY environment variable, which stays out of shell history",
      ),
    )
    .addOption(new Option("--base-url <url>", "API base URL").hideHelp())
    .showHelpAfterError()
    .exitOverride()
    .configureOutput({ writeOut: io.stdout, writeErr: io.stderr })
    .addHelpText(
      "after",
      `
Examples:
  $ export NOVITORA_API_KEY=ak_...
  $ novitora convert report.docx --to pdf
  $ novitora convert "docs/*.docx" --to pdf --out build/pdf
  $ novitora convert photo.heic --to jpg --option resizeWidth=1600 --option stripMetadata=true
  $ novitora convert --url https://example.com/report.docx --to pdf
  $ novitora formats --from png

Docs: https://novitora.com/docs/api`,
    );

  program
    .command("convert")
    .description("Convert one or more files; each result is saved next to its input unless --out says otherwise.")
    .argument("[files...]", 'files or glob patterns, such as "docs/*.docx" (quote globs)')
    .option("-t, --to <format>", "target format, such as pdf, webp or mp3")
    .option("-f, --from <format>", "source format, when a file name has no extension")
    .option(
      "-u, --url <address>",
      "convert the file at this https address instead of a local one; repeatable",
      collect,
      [],
    )
    .option("-o, --out <path>", "output folder, or the output file when converting one file")
    .option(
      "-O, --option <key=value>",
      "conversion option, repeatable; `novitora formats` lists each pair's",
      collect,
      [],
    )
    .option("--overwrite", "replace output files that already exist")
    .option("--json", "print the results as JSON")
    .option("--no-wait", "return when the API answers instead of waiting for long jobs")
    .option("-c, --concurrency <n>", "files converted at once", positiveInt, 2)
    .option("--max-wait <seconds>", "give up waiting for one job after this long", positiveSeconds, 1800)
    .option("--signed-url <url>", "a pre-signed URL from `novitora sign`; no API key needed")
    .action(async (files: string[], flags: ConvertFlags) => {
      exitCode = await convertCommand(files, flags, program.opts<GlobalFlags>(), run, io);
    });

  program
    .command("formats")
    .description("List the conversions the API offers and the options each takes.")
    .option("-f, --from <format>", "only conversions from this format")
    .option("-t, --to <format>", "only conversions to this format")
    .option("--json", "print as JSON")
    .action(async (flags: { from?: string; to?: string; json?: boolean }) => {
      const client = clientFor(program.opts<GlobalFlags>(), run, false);
      const { conversions } = await client.formats.list();
      const from = flags.from?.toLowerCase().replace(/^\./, "");
      const to = flags.to?.toLowerCase().replace(/^\./, "");
      const pairs = conversions.filter((p) => (!from || p.source === from) && (!to || p.target === to));
      if (flags.json) {
        io.stdout(`${JSON.stringify(pairs, null, 2)}\n`);
      } else {
        for (const p of pairs) {
          io.stdout(`${p.source} -> ${p.target}${p.options?.length ? `  (options: ${p.options.join(", ")})` : ""}\n`);
        }
      }
      if (pairs.length === 0) {
        io.stderr("novitora: no conversion matches.\n");
        exitCode = EXIT_FAILED;
      }
    });

  const jobs = program.command("jobs").description("Check, wait for, or clean up a conversion job.");
  jobs
    .command("get")
    .description("Print a job's status as JSON.")
    .argument("<fileId>")
    .action(async (fileId: string) => {
      const job = await clientFor(program.opts<GlobalFlags>(), run, true).jobs.retrieve(fileId);
      io.stdout(`${JSON.stringify(job, null, 2)}\n`);
      if (job.status === "failed") exitCode = EXIT_FAILED;
    });
  jobs
    .command("wait")
    .description("Wait for a job and save its result.")
    .argument("<fileId>")
    .option("-o, --out <path>", "where to save the result (default: the API's file name, here)")
    .option("--overwrite", "replace the output file if it exists")
    .option("--max-wait <seconds>", "give up after this long", positiveSeconds, 1800)
    .action(async (fileId: string, flags: { out?: string; overwrite?: boolean; maxWait: number }) => {
      const result = await clientFor(program.opts<GlobalFlags>(), run, true).jobs.wait(fileId, {
        maxWait: flags.maxWait * 1000,
      });
      const cwd = run.cwd ?? process.cwd();
      // The API's file name is only ever a name, never a path, so an answer cannot choose another folder.
      const name = basename(result.fileName);
      const intoFolder = !flags.out || /[\\/]$/.test(flags.out) || (await isDirectory(resolve(cwd, flags.out)));
      if (intoFolder && (name === "" || name === "." || name === "..")) {
        throw new NovitoraError(`The API gave no usable file name for ${fileId}; pass --out <file>.`);
      }
      let output = resolve(cwd, flags.out ?? name);
      if (flags.out && intoFolder) output = join(output, name);
      if (!flags.overwrite && (await exists(output))) {
        throw new NovitoraError(`${output} exists; pass --overwrite to replace it.`);
      }
      await mkdir(dirname(output), { recursive: true });
      await result.saveTo(output);
      io.stdout(`${output}\n`);
    });
  jobs
    .command("delete-files")
    .description("Delete a finished job's stored input and result now, instead of at the scheduled cleanup.")
    .argument("<fileId>")
    .action(async (fileId: string) => {
      const answer = await clientFor(program.opts<GlobalFlags>(), run, true).jobs.deleteFiles(fileId);
      io.stdout(`${answer.status}\n`);
    });

  program
    .command("sign")
    .description("Mint a pre-signed conversion URL that works without an API key until it expires.")
    .requiredOption("-f, --from <format>", "source format")
    .requiredOption("-t, --to <format>", "target format")
    .option("--expires-in <seconds>", "lifetime, 60 to 86400 seconds (default 3600)", positiveInt)
    .option("--json", "print the URL, method and expiry as JSON")
    .action(async (flags: { from: string; to: string; expiresIn?: number; json?: boolean }) => {
      const signed = await clientFor(program.opts<GlobalFlags>(), run, true).sign({
        from: flags.from,
        to: flags.to,
        ...(flags.expiresIn ? { expiresIn: flags.expiresIn } : {}),
      });
      io.stdout(flags.json ? `${JSON.stringify(signed, null, 2)}\n` : `${signed.url}\n`);
    });

  return { program, exitCode: () => exitCode };
};

/** Runs the CLI and returns its exit code; never calls `process.exit` itself. */
export const run = async (argv: string[], options: RunOptions = {}): Promise<number> => {
  const io: Io = options.io ?? {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
  const { program, exitCode } = buildProgram({ ...options, io, env: options.env ?? process.env });
  try {
    await program.parseAsync(argv, { from: "user" });
    return exitCode();
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.code === "commander.helpDisplayed" || error.code === "commander.version") return EXIT_OK;
      if (error.code === "commander.help") return EXIT_OK;
      return EXIT_USAGE;
    }
    if (error instanceof UsageError) {
      io.stderr(`novitora: ${error.message}\n`);
      return EXIT_USAGE;
    }
    const { message, requestId } = describe(error);
    io.stderr(`novitora: ${message}${requestId ? ` (request ${requestId})` : ""}\n`);
    return EXIT_FAILED;
  }
};

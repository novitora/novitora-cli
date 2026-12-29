// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { dirname } from "node:path";
import { type ClientOptions, hasEnded, type Job, Novitora } from "@novitora/sdk/node";
import { Command, CommanderError, InvalidArgumentError } from "commander";
import { UsageError } from "./inputs.js";
import { type RunFlags, type Schema, toolOf } from "./plan.js";
import { checkFolder, checkFree, outOf, type Place, saveJob } from "./results.js";
import {
  type Context,
  describe,
  EXIT_FAILED,
  EXIT_OK,
  EXIT_STOPPED,
  EXIT_USAGE,
  exitOf,
  type Io,
  NotReadyError,
  printPath,
  runTool,
  say,
  sayError,
} from "./run.js";
import { VERSION } from "./version.js";
import { type ListenFlags, listen } from "./webhooks/listen.js";
import { type TriggerFlags, trigger } from "./webhooks/trigger.js";

export interface RunOptions {
  /** More client options, for tests. */
  client?: ClientOptions;
  io?: Partial<Io>;
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** Stops the work, as Ctrl-C does. */
  signal?: AbortSignal;
  /** Milliseconds between two looks of `listen`, for tests. */
  lookEvery?: number;
}

const wholeNumber = (value: string): number => {
  if (!/^[1-9]\d*$/.test(value)) throw new InvalidArgumentError("It has to be a whole number of 1 or more.");
  return Number(value);
};
const seconds = (value: string): number => {
  if (!/^\d+(\.\d+)?$/.test(value)) throw new InvalidArgumentError("It has to be a number of seconds.");
  return Number(value);
};
const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

const readStdin = async (): Promise<string> => {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  return text;
};

const processIo: Io = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  stdin: readStdin,
};

const EXAMPLES = `
Examples:
  $ export NOVITORA_API_KEY=nvt_live_eu_...
  $ novitora convert report.docx --to pdf
  $ novitora convert "docs/*.docx" --to pdf --out build/pdf
  $ novitora run compress-image photos --out small
  $ novitora run merge-pdf cover.pdf report.pdf --out all.pdf
  $ novitora run split-pdf https://example.com/book.pdf -O every=6 --each --out chapters/
  $ novitora tools compress-pdf
  $ novitora listen --to localhost:3000/novitora

Exit codes: 0 done, 1 a file failed, 2 wrong command line, 3 key, credits or a limit, 4 not ready within --max-wait,
130 stopped.

Docs: https://novitora.com/docs/api/cli`;

const buildProgram = (run: RunOptions, io: Io, done: (code: number) => void): Command => {
  const env = run.env ?? process.env;
  const cwd = run.cwd ?? process.cwd();
  const signal = run.signal ?? new AbortController().signal;
  const program = new Command();
  program
    .name("novitora")
    .description("Convert, compress, merge, split and edit files with the Novitora API.")
    .version(VERSION, "-v, --version")
    .showHelpAfterError("Add --help to see how it is used.")
    .exitOverride()
    .configureOutput({ writeOut: io.stdout, writeErr: io.stderr })
    .addHelpText("after", EXAMPLES);

  const contextFor = (needsKey = true): Context => {
    // Never as an option: everybody on the machine can read the command line of a running program.
    const apiKey = env.NOVITORA_API_KEY?.trim();
    if (needsKey && !apiKey) {
      throw new UsageError(
        "There is no API key: set NOVITORA_API_KEY. Make a key at https://novitora.com/account/api-keys.",
      );
    }
    try {
      const client = new Novitora({
        apiKey: apiKey || null,
        ...(env.NOVITORA_BASE_URL ? { baseURL: env.NOVITORA_BASE_URL } : {}),
        // NOVITORA_USER_AGENT: a program that runs this one, such as our GitHub Action, puts its name first.
        userAgent: [env.NOVITORA_USER_AGENT, `novitora-cli/${VERSION}`].filter(Boolean).join(" "),
        ...run.client,
      });
      return { client, apiKey: apiKey ?? "", io, env, cwd, signal };
    } catch (error) {
      // A key or an address that cannot be right. The library calls the address by its own name.
      throw new UsageError((error as Error).message.replace(/^baseURL\b/, "NOVITORA_BASE_URL"));
    }
  };
  const print = (value: unknown) => io.stdout(`${JSON.stringify(value, null, 2)}\n`);

  const withRunOptions = (command: Command): Command =>
    command
      .option("-t, --to <format>", "the format to make, such as pdf, webp or mp3")
      .option("-f, --from <format>", "the format of the files, when their names do not say it")
      .option("-O, --option <name=value>", "an option of the tool; repeat it for more", collect)
      .option("-E, --option-env <name=VARIABLE>", "an option from an environment variable, such as a password", collect)
      .option("--options <json>", "options as a JSON object; - reads it from the standard input")
      .option("-F, --file <field=path>", "a file for another field of the tool, such as subtitles=film.srt", collect)
      .option("-o, --out <path>", "a folder for the results, or the file when there is one result")
      .option("--each", "save every file of a job on its own instead of one ZIP")
      .option("--together", "one job with all the files, such as several pictures in one PDF")
      .option("--overwrite", "replace files that exist")
      .option("--again", "do the same work once more; it costs again")
      .option("--json", "print one JSON list instead of paths")
      .option("--no-wait", "only start the jobs and print their ids")
      .option("--max-wait <seconds>", "stop waiting for a job after this long; the job goes on", seconds)
      .option("-c, --concurrency <number>", "files at the same time", wholeNumber, 8);

  withRunOptions(program.command("run"))
    .description("Run a tool on files, folders, patterns or https:// links. `novitora tools` lists the tools.")
    .argument("<tool>", "such as compress-pdf")
    .argument("[files...]", 'such as report.pdf, photos/ or "docs/*.docx"')
    .action(async (tool: string, files: string[], flags: RunFlags) =>
      done(await runTool(tool, files, flags, contextFor())),
    );

  withRunOptions(program.command("convert"))
    .description("Turn files into another format. Short for `novitora run convert`.")
    .argument("[files...]", 'such as report.docx, letters/ or "docs/*.docx"')
    .action(async (files: string[], flags: RunFlags) => done(await runTool("convert", files, flags, contextFor())));

  program
    .command("tools")
    .description("List the tools, or show what one of them takes.")
    .argument("[tool]")
    .option("-f, --from <format>", "for convert: only what fits files of this format")
    .option("-t, --to <format>", "for convert: only what fits this new format")
    .option("--json", "print as JSON")
    .action(async (name: string | undefined, flags: { from?: string; to?: string; json?: boolean }) => {
      const { client } = contextFor(false);
      if (!name) {
        const all = [];
        for await (const one of client.tools.list({}, { signal })) all.push(one);
        if (flags.json) return print(all);
        const width = Math.max(...all.map((one) => one.name.length));
        for (const one of all) io.stdout(`${one.name.padEnd(width)}  ${one.title}\n`);
        return;
      }
      const tool = await toolOf(client, name, { to: flags.to, from_format: flags.from }, signal);
      if (flags.json) return print(tool);
      io.stdout(`${tool.name}: ${tool.description}\n`);
      const files = new Set(tool.file_fields.map((one) => one.name));
      for (const one of tool.file_fields) {
        const count = one.max_files > 1 ? `up to ${one.max_files} files: ` : "";
        io.stdout(`\n  ${one.name}  (${count}${one.accepts.join(", ")})\n`);
      }
      for (const { properties = {}, required = [] } of [tool.input_schema, tool.settings_schema] as Schema[]) {
        for (const [option, field] of Object.entries(properties)) {
          if (files.has(option)) continue;
          const values = field.enum ?? field["x-extensible-enum"] ?? [field.type ?? []].flat();
          const facts = [values.join(" | ")];
          if (required.includes(option)) facts.push("required");
          if (field.default !== undefined && field.default !== null)
            facts.push(`${JSON.stringify(field.default)} when left out`);
          io.stdout(`\n  ${option}  (${facts.join(", ")})\n    ${field.description ?? ""}\n`);
        }
      }
      if (tool.needs_one_of.length > 0)
        io.stdout(`\nAt least one of these is needed: ${tool.needs_one_of.join(", ")}\n`);
      io.stdout(`\n${tool.docs_url}\n`);
    });

  program
    .command("formats")
    .description("List what can be turned into what.")
    .option("-f, --from <format>", "only from this format")
    .option("-t, --to <format>", "only what can become this format")
    .option("--json", "print as JSON")
    .action(async (flags: { from?: string; to?: string; json?: boolean }) => {
      const { client } = contextFor(false);
      const query = { ...(flags.from ? { from_format: flags.from } : {}), ...(flags.to ? { to: flags.to } : {}) };
      const found = [];
      for await (const one of client.formats.list(query, { signal })) found.push(one);
      if (flags.json) print(found);
      else for (const one of found) io.stdout(`${one.name} -> ${flags.to ?? one.converts_to.join(", ")}\n`);
      if (found.length === 0) {
        say(io, "There is no such conversion.");
        done(EXIT_FAILED);
      }
    });

  const jobs = program.command("jobs").description("List, read, fetch, cancel or delete jobs.");
  jobs
    .command("list")
    .description("List the newest jobs.")
    .option("--status <status>", "only jobs in this state, such as failed")
    .option("--tool <tool>", "only jobs of this tool")
    .option("--reference <text>", "only jobs with this reference")
    .option("-n, --limit <number>", "how many", wholeNumber, 20)
    .option("--json", "print as JSON")
    .action(async (flags: { status?: string; tool?: string; reference?: string; limit: number; json?: boolean }) => {
      const { json, limit, ...query } = flags;
      const found: Job[] = [];
      for await (const one of contextFor().client.jobs.list({ ...query, limit: Math.min(limit, 100) }, { signal })) {
        found.push(one as Job);
        if (found.length >= limit) break;
      }
      if (json) return print(found);
      for (const one of found) io.stdout(`${one.id}  ${one.status.padEnd(9)}  ${one.created_at}  ${one.tool}\n`);
    });
  jobs
    .command("get")
    .description("Print a job as JSON.")
    .argument("<id>")
    .action(async (id: string) => {
      const job = await contextFor().client.jobs.get(id, {}, { signal });
      print(job);
      if (job.status === "failed") done(EXIT_FAILED);
    });
  jobs
    .command("wait")
    .description("Wait for a job and save its result.")
    .argument("<id>")
    .option("-o, --out <path>", "a folder, or the file to save it as; the current folder when left out")
    .option("--each", "save every file on its own instead of one ZIP")
    .option("--overwrite", "replace files that exist")
    .option("--max-wait <seconds>", "stop waiting after this long; the job goes on", seconds)
    .action(async (id: string, flags: { out?: string; each?: boolean; overwrite?: boolean; maxWait?: number }) => {
      const context = contextFor();
      const out = await outOf(flags, cwd);
      const folder = out.folder ?? (out.file ? dirname(out.file) : cwd);
      // Before the waiting, which can take an hour. Without --out the job may be one that saves nothing.
      if (flags.out !== undefined) await checkFolder(folder);
      if (out.file) await checkFree(out.file, flags.overwrite === true);
      const maxWait = flags.maxWait === undefined ? {} : { maxWait: flags.maxWait * 1000 };
      const job = await context.client.wait(id, { signal, ...maxWait });
      if (!hasEnded(job)) throw new NotReadyError(flags.maxWait);
      if (job.output_count > 0) await checkFolder(folder);
      const place: Place = {
        folder,
        name: undefined,
        isTaken: () => false,
        tool: job.tool,
        overwrite: flags.overwrite === true,
        each: flags.each === true,
        ...out,
      };
      const paths = await saveJob(context.client, job, place, signal);
      for (const path of paths) printPath(io, path);
      if (paths.length === 0) print(job.data);
    });
  jobs
    .command("cancel")
    .description("Stop a job.")
    .argument("<id>")
    .action(async (id: string) => {
      const job = await contextFor().client.jobs.cancel(id, { signal });
      io.stdout(`${job.status}\n`);
    });
  jobs
    .command("delete")
    .description("Delete a job with its files now, not after 24 hours.")
    .argument("<id>")
    .action(async (id: string) => {
      await contextFor().client.jobs.delete(id, { signal });
      io.stdout("deleted\n");
    });

  program
    .command("listen")
    .description("Receive webhooks on this computer: each job that ends goes to your program as a signed event.")
    .requiredOption("--to <address>", "where your program listens, such as localhost:3000/novitora")
    .option("--events <types>", "only these, such as job.failed,batch.finished; repeat it for more", collect)
    .option("--since <time>", "also what ended before now, such as 30m, 1h or 2d")
    .action(async (flags: ListenFlags) => {
      await listen(flags, contextFor(), run.lookEvery);
    });
  program
    .command("trigger")
    .description("Send your program a sample event, without a job and without a key.")
    .argument("[type]", "such as job.succeeded, job.failed or batch.finished")
    .option("--to <address>", "where your program listens; that of the last `novitora listen` when left out")
    .option("--code <code>", "why the job failed, such as password_required")
    .option("--late", "an event that comes a day late: its files are deleted")
    .option("--twice", "the same event two times")
    .option("--wrong-signature", "an event that your program has to refuse")
    .action(async (type: string | undefined, flags: TriggerFlags) =>
      done(await trigger(type, flags, { io, env, signal })),
    );

  program
    .command("account")
    .description("Show credits and limits as JSON.")
    .action(async () => print(await contextFor().client.account.get({ signal })));

  return program;
};

/** Runs the command line and gives its exit code; it never ends the process itself. */
export const run = async (argv: string[], options: RunOptions = {}): Promise<number> => {
  const io: Io = { ...processIo, ...options.io };
  let code: number = EXIT_OK;
  try {
    await buildProgram(options, io, (one) => {
      code = one;
    }).parseAsync(argv, { from: "user" });
    return code;
  } catch (error) {
    if (options.signal?.aborted) {
      say(io, "stopped.");
      return EXIT_STOPPED;
    }
    if (error instanceof CommanderError) return error.exitCode === 0 ? EXIT_OK : EXIT_USAGE;
    if (error instanceof UsageError) {
      say(io, error.message);
      return EXIT_USAGE;
    }
    sayError(io, "", describe(error));
    return exitOf(error);
  }
};

// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { type ClientOptions, hasEnded, type Job, Novitora, type NovitoraEvent } from "@novitora/sdk/node";
import { Argument, Command, CommanderError, InvalidArgumentError } from "commander";
import { complete, SCRIPTS } from "./completion.js";
import { examine, linesOf } from "./doctor.js";
import { jsonOf, oneLine, plain, UsageError } from "./inputs.js";
import { PipedFile } from "./pipe.js";
import { type RunFlags, type Schema, toolOf } from "./plan.js";
import { checkFolder, checkFree, outOf, type Place, pipeJob, saveJob } from "./results.js";
import {
  blankResult,
  type Context,
  describe,
  EXIT_FAILED,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_STOPPED,
  EXIT_USAGE,
  exitOf,
  type Io,
  NotReadyError,
  printPath,
  type Restore,
  type Result,
  runTool,
  say,
  sayError,
} from "./run.js";
import { type Access, accessOf, hintFor, others } from "./sign-in/access.js";
import { addSignInCommands, type SignInOptions } from "./sign-in/commands.js";
import { systemKeychain } from "./sign-in/keychain.js";
import { ProfileStore } from "./sign-in/store.js";
import { wantsTelemetry } from "./telemetry.js";
import { VERSION } from "./version.js";
import type { Pace } from "./watch.js";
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
  /** Another keychain, sign-in server and browser, for tests. */
  signIn?: SignInOptions;
  /** Another pace for `--watch`, for tests. In milliseconds. */
  pace?: Pace;
  /** Milliseconds between two looks of `listen`, for tests. */
  lookEvery?: number;
  /**
   * For a program that keeps the results of earlier runs elsewhere, as our GitHub Action does: gives the files of a line
   * of `--record`. They are put where this run saves its results. Undefined when they are lost, or not all there: then the
   * work is done anew. What is in their way is an error, as for a new result.
   */
  restore?: Restore;
  /** Is told what a pattern, a folder or a name found no file for. Then that is no mistake, and the others are done. */
  nothingFound?: (text: string) => void;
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

/** What somebody types or pastes. With an editor of its own: a terminal cuts a long line off. */
async function* readLines(signal: AbortSignal): AsyncGenerator<string> {
  const reader = createInterface({ input: process.stdin, output: process.stderr, terminal: process.stdin.isTTY });
  // The editor takes Ctrl-C for itself.
  // On Windows `process.kill` would end this program at once, without a word.
  reader.on("SIGINT", () => {
    if (!process.emit("SIGINT", "SIGINT")) process.kill(process.pid, "SIGINT");
  });
  signal.addEventListener("abort", () => reader.close(), { once: true });
  yield* reader;
}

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
  lines: readLines,
  width: () => (process.stderr.isTTY && process.env.TERM !== "dumb" ? process.stderr.columns || 80 : undefined),
  stdinBytes: () => process.stdin,
  stdoutBytes: (bytes) =>
    new Promise((resolve, reject) => {
      process.stdout.write(bytes, (error) => (error ? reject(error) : resolve()));
    }),
  isTerminal: {
    get stdin() {
      return process.stdin.isTTY === true;
    },
    get stdout() {
      return process.stdout.isTTY === true;
    },
  },
};

const EXAMPLES = `
Examples:
  $ novitora login
  $ novitora convert report.docx --to pdf
  $ novitora convert "docs/*.docx" --to pdf --out build/pdf
  $ novitora run compress-image photos --out small
  $ novitora convert scans --to pdf --out done --max-credits 6000 --record run.jsonl
  $ novitora run merge-pdf cover.pdf report.pdf --out all.pdf
  $ novitora run split-pdf https://example.com/book.pdf -O every=6 --each --out chapters/
  $ novitora tools compress-pdf
  $ novitora listen --to localhost:3000/novitora
  $ cat report.docx | novitora convert - --from docx --to pdf --out - > report.pdf

A folder stands for all files in it that fit, those of its subfolders too, and --out keeps the subfolders.
After a stop or a crash the same command goes on where it was, and nothing is paid twice. With --json, \`run\` and \`convert\` print a
list with an entry for each job: \`error\` says why one failed. Nothing ever asks a question.
Something does not work? \`novitora doctor\` looks at the key, the network and the folder, and says what to do.

Exit codes: 0 done, 1 a file failed, 2 wrong command line, 3 key, credits or a limit, 4 not ready within --max-wait,
130 stopped.

A script takes its key from the variable NOVITORA_API_KEY, which comes before any sign-in.

Docs: https://novitora.com/docs/api/cli`;

/** What the command line has said so far, for the case that it fails. */
interface Heard {
  /** Such as `run` or `jobs wait`. */
  command: string[];
}

const buildProgram = (
  run: RunOptions,
  io: Io,
  pipe: PipedFile,
  heard: Heard,
  done: (code: number) => void,
  used: (access: Access) => void,
): Command => {
  const env = run.env ?? process.env;
  const cwd = run.cwd ?? process.cwd();
  const signal = run.signal ?? new AbortController().signal;
  const program = new Command();
  program
    .name("novitora")
    .description("Convert, compress, merge, split and edit files with the Novitora API.")
    .version(VERSION, "-v, --version")
    .option("--profile <name>", "use the sign-in that `novitora login --profile <name>` made")
    .showHelpAfterError("Add --help to see how it is used.")
    .exitOverride()
    .configureOutput({ writeOut: io.stdout, writeErr: io.stderr })
    .addHelpText("after", EXAMPLES)
    .hook("preSubcommand", (_, one) => {
      heard.command = [one.name()];
    });

  const slow = () => say(io, "waiting for the keychain. Does it ask you to unlock it?");
  const store = new ProfileStore(env, run.signIn?.keychain ?? systemKeychain(slow));
  const named = (): string | undefined => program.opts<{ profile?: string }>().profile;
  const access = async (): Promise<Access> => {
    const found = await accessOf(env, named(), store, run.signIn?.send);
    if (!found) {
      throw new UsageError(
        `Nobody is signed in. Sign in with: novitora login${await others(store)}. ` +
          "A script sets NOVITORA_API_KEY, with a key from https://novitora.com/account/api-keys.",
      );
    }
    if (found.from === "NOVITORA_API_KEY" && named() !== undefined)
      say(io, `NOVITORA_API_KEY is set and comes first, so the profile ${named()} is not used.`);
    used(found);
    return found;
  };
  const clientFor = (apiKey: ClientOptions["apiKey"], onEvent?: (event: NovitoraEvent) => void): Novitora => {
    try {
      return new Novitora({
        apiKey: apiKey ?? null,
        onEvent,
        ...(env.NOVITORA_BASE_URL ? { baseURL: env.NOVITORA_BASE_URL } : {}),
        // NOVITORA_USER_AGENT: a program that runs this one, such as our GitHub Action, puts its name first.
        userAgent: [env.NOVITORA_USER_AGENT, `novitora-cli/${VERSION}`].filter(Boolean).join(" "),
        telemetry: wantsTelemetry(env),
        ...run.client,
      });
    } catch (error) {
      // A key or an address that cannot be right. The library calls the address by its own name.
      throw new UsageError((error as Error).message.replace(/^baseURL\b/, "NOVITORA_BASE_URL"));
    }
  };
  const contextFor = async (needsKey = true): Promise<Context> => {
    // The key is never an option: everybody on the machine can read the command line of a running program.
    const found = needsKey ? await access() : undefined;
    const hint = (error: unknown) => hintFor(found, error);
    const context: Context = {
      client: clientFor(found?.apiKey, (event) => context.hear?.(event)),
      workSecret: found?.workSecret ?? "",
      hint,
      io,
      env,
      cwd,
      signal,
      pipe,
      restore: run.restore,
      nothingFound: run.nothingFound,
      ...(run.pace ? { pace: run.pace } : {}),
    };
    return context;
  };
  const print = (value: unknown) => io.stdout(`${jsonOf(value)}\n`);
  const show = (text: string) => io.stdout(plain(text));
  /** One line for one thing of a list. */
  const showLine = (text: string) => io.stdout(`${oneLine(plain(text))}\n`);

  const withRunOptions = (command: Command): Command =>
    command
      .option("-t, --to <format>", "the format to make, such as pdf, webp or mp3")
      .option("-f, --from <format>", "the format of the files, when their names do not say it")
      .option("-O, --option <name=value>", "an option of the tool; repeat it for more", collect)
      .option("-E, --option-env <name=VARIABLE>", "an option from an environment variable, such as a password", collect)
      .option("--options <json>", "options as a JSON object; - reads it from the standard input")
      .option("-F, --file <field=path>", "a file for another field of the tool, such as subtitles=film.srt", collect)
      .option(
        "-o, --out <path>",
        "a folder for the results, or the file when there is one result; - writes it to the standard output",
      )
      .option("--each", "save every file of a job on its own instead of one ZIP")
      .option("--together", "one job with all the files, such as several pictures in one PDF")
      .option("--overwrite", "replace files that exist")
      .option("--again", "do the same work once more; it costs again")
      .option("--exclude <pattern>", 'leave these files out, such as "drafts/**"; repeat it for more', collect)
      .option("--dry-run", "only say what it would cost and how the results would be called")
      .option("--max-credits <number>", "the most that this run may spend", wholeNumber)
      .option("--record <file>", "write a line for each finished file, and leave alone what is done by that file")
      .option("--watch", "keep looking at the folder, and work on what is new")
      .option("--json", "print one JSON list instead of paths")
      .option("--no-wait", "only start the jobs and print their ids")
      .option("--max-wait <seconds>", "stop waiting for a job, or for a limit to pass, after this long", seconds)
      .option("-c, --concurrency <number>", "files at the same time", wholeNumber, 8);

  withRunOptions(program.command("run"))
    .description("Run a tool on files, folders, patterns or https:// links. `novitora tools` lists the tools.")
    .argument("<tool>", "such as compress-pdf")
    .argument("[files...]", 'such as report.pdf, photos/ or "docs/*.docx"; - reads the standard input')
    .action(async (tool: string, files: string[], flags: RunFlags) =>
      done(await runTool(tool, files, flags, await contextFor())),
    );

  withRunOptions(program.command("convert"))
    .description("Turn files into another format. Short for `novitora run convert`.")
    .argument("[files...]", 'such as report.docx, letters/ or "docs/*.docx"; - reads the standard input')
    .action(async (files: string[], flags: RunFlags) =>
      done(await runTool("convert", files, flags, await contextFor())),
    );

  program
    .command("tools")
    .description("List the tools, or show what one of them takes.")
    .argument("[tool]")
    .option("-f, --from <format>", "for convert: only what fits files of this format")
    .option("-t, --to <format>", "for convert: only what fits this new format")
    .option("--json", "print as JSON")
    .action(async (name: string | undefined, flags: { from?: string; to?: string; json?: boolean }) => {
      const { client } = await contextFor(false);
      if (!name) {
        const all = [];
        for await (const one of client.tools.list({}, { signal })) all.push(one);
        if (flags.json) return print(all);
        const width = all.reduce((most, one) => Math.min(60, Math.max(most, one.name.length)), 0);
        for (const one of all) showLine(`${one.name.padEnd(width)}  ${one.title}`);
        return;
      }
      const tool = await toolOf(client, name, { to: flags.to, from_format: flags.from }, signal);
      if (flags.json) return print(tool);
      show(`${tool.name}: ${tool.description}\n`);
      const files = new Set(tool.file_fields.map((one) => one.name));
      for (const one of tool.file_fields) {
        const count = one.max_files > 1 ? `up to ${one.max_files} files: ` : "";
        show(`\n  ${one.name}  (${count}${one.accepts.join(", ")})\n`);
      }
      for (const { properties = {}, required = [] } of [tool.input_schema, tool.settings_schema] as Schema[]) {
        for (const [option, field] of Object.entries(properties)) {
          if (files.has(option)) continue;
          const values = field.enum ?? field["x-extensible-enum"] ?? [field.type ?? []].flat();
          const facts = [values.join(" | ")];
          if (required.includes(option)) facts.push("required");
          if (field.default !== undefined && field.default !== null)
            facts.push(`${JSON.stringify(field.default)} when left out`);
          show(`\n  ${option}  (${facts.join(", ")})\n    ${field.description ?? ""}\n`);
        }
      }
      if (tool.needs_one_of.length > 0) show(`\nAt least one of these is needed: ${tool.needs_one_of.join(", ")}\n`);
      show(`\n${tool.docs_url}\n`);
    });

  program
    .command("formats")
    .description("List what can be turned into what.")
    .option("-f, --from <format>", "only from this format")
    .option("-t, --to <format>", "only what can become this format")
    .option("--json", "print as JSON")
    .action(async (flags: { from?: string; to?: string; json?: boolean }) => {
      const { client } = await contextFor(false);
      const query = { ...(flags.from ? { from_format: flags.from } : {}), ...(flags.to ? { to: flags.to } : {}) };
      const found = [];
      for await (const one of client.formats.list(query, { signal })) found.push(one);
      if (flags.json) print(found);
      else for (const one of found) showLine(`${one.name} -> ${flags.to ?? one.converts_to.join(", ")}`);
      if (found.length === 0) {
        say(io, "There is no such conversion.");
        done(EXIT_FAILED);
      }
    });

  const jobs = program
    .command("jobs")
    .description("List, read, fetch, cancel or delete jobs.")
    .hook("preSubcommand", (_, one) => {
      heard.command = ["jobs", one.name()];
    });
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
      const { client } = await contextFor();
      for await (const one of client.jobs.list({ ...query, limit: Math.min(limit, 100) }, { signal })) {
        found.push(one as Job);
        if (found.length >= limit) break;
      }
      if (json) return print(found);
      for (const one of found) showLine(`${one.id}  ${one.status.padEnd(9)}  ${one.created_at}  ${one.tool}`);
    });
  jobs
    .command("get")
    .description("Print a job as JSON.")
    .argument("<id>")
    .option("--json", "print as JSON, which it does in any case")
    .action(async (id: string) => {
      const job = await (await contextFor()).client.jobs.get(id, {}, { signal });
      print(job);
      if (job.status === "failed") done(EXIT_FAILED);
    });
  jobs
    .command("wait")
    .description("Wait for a job and save its result.")
    .argument("<id>")
    .option(
      "-o, --out <path>",
      "a folder, or the file to save it as; - is the standard output; else the current folder",
    )
    .option("--each", "save every file on its own instead of one ZIP")
    .option("--overwrite", "replace files that exist")
    .option("--max-wait <seconds>", "stop waiting after this long; the job goes on", seconds)
    .option("--json", "print one JSON list instead of paths")
    .action(async (id: string, flags: WaitFlags) => {
      const context = await contextFor();
      const out = await outOf(flags, cwd);
      if (out.pipe && flags.json)
        throw new UsageError("--json and --out - both write to the standard output. Take one of them.");
      const folder = out.folder ?? (out.file ? dirname(out.file) : cwd);
      // Before the waiting, which can take an hour. Without --out the job may be one that saves nothing.
      if (flags.out !== undefined && !out.pipe) await checkFolder(folder);
      if (out.file) await checkFree(out.file, flags.overwrite === true);
      const maxWait = flags.maxWait === undefined ? {} : { maxWait: flags.maxWait * 1000 };
      const result: Result = { ...blankResult(), job_id: id };
      const note = ({ inputs, status, data, credits, warnings }: Job) =>
        Object.assign(result, { inputs: inputs.map(({ name }) => name), status, data, credits, warnings });
      try {
        const job = await context.client.wait(id, { signal, ...maxWait, onUpdate: note });
        note(job);
        if (!hasEnded(job)) throw new NotReadyError(flags.maxWait);
        if (out.pipe && (await pipeJob(context.client, job, io, signal, (text) => say(io, text)))) return;
        if (job.output_count > 0 && !out.pipe) await checkFolder(folder);
        const place: Place = {
          folder,
          name: undefined,
          isTaken: () => false,
          tool: job.tool,
          overwrite: flags.overwrite === true,
          each: flags.each === true,
          ...out,
        };
        result.outputs = await saveJob(context.client, job, place, signal);
        if (flags.json) return print([result]);
        for (const path of result.outputs) printPath(io, path);
        if (result.outputs.length === 0) print(job.data);
      } catch (error) {
        if (!flags.json || signal.aborted) throw error;
        result.error = describe(error);
        sayError(io, "", result.error);
        print([result]);
        done(error instanceof UsageError ? EXIT_USAGE : exitOf(error));
      }
    });
  jobs
    .command("cancel")
    .description("Stop a job.")
    .argument("<id>")
    .option("--json", "print the job as JSON")
    .action(async (id: string, flags: { json?: boolean }) => {
      const job = await (await contextFor()).client.jobs.cancel(id, { signal });
      if (flags.json) return print(job);
      showLine(job.status);
    });
  jobs
    .command("delete")
    .description("Delete a job with its files now, not after 24 hours.")
    .argument("<id>")
    .option("--json", "print as JSON")
    .action(async (id: string, flags: { json?: boolean }) => {
      await (await contextFor()).client.jobs.delete(id, { signal });
      if (flags.json) return print({ id, deleted: true });
      io.stdout("deleted\n");
    });

  program
    .command("listen")
    .description("Receive webhooks on this computer: each job that ends goes to your program as a signed event.")
    .requiredOption("--to <address>", "where your program listens, such as localhost:3000/novitora")
    .option("--events <types>", "only these, such as job.failed,batch.finished; repeat it for more", collect)
    .option("--since <time>", "also what ended before now, such as 30m, 1h or 2d")
    .action(async (flags: ListenFlags) => {
      await listen(flags, await contextFor(), run.lookEvery);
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
    .option("--json", "print as JSON, which it does in any case")
    .action(async () => print(await (await contextFor()).client.account.get({ signal })));

  program
    .command("doctor")
    .description("Look at the version, the key, the network and the folder, and say what to do. Shows no key.")
    .option("--json", "print as JSON")
    .action(async (flags: { json?: boolean }) => {
      const report = await examine({
        env,
        cwd,
        signal,
        access: () => accessOf(env, named(), store, run.signIn?.send),
        ...(run.client ? { client: run.client } : {}),
      });
      if (flags.json) print(report);
      else show(linesOf(report));
      const failed = report.checks.filter(({ status }) => status === "fail").map(({ name }) => name);
      if (failed.length > 0)
        done(failed.some((one) => one === "key" || one === "credits") ? EXIT_REFUSED : EXIT_FAILED);
    });

  program
    .command("completion")
    .description("Print the script that lets the Tab key complete commands, tools, options and formats.")
    .addArgument(new Argument("<shell>").choices(Object.keys(SCRIPTS)))
    .action((shell: string) => {
      io.stdout(SCRIPTS[shell] as string);
    });

  const signIn = { io, env, signal, store, options: run.signIn ?? {}, named, clientFor, done };
  addSignInCommands(program, signIn, access);
  return program;
};

interface WaitFlags {
  out?: string;
  each?: boolean;
  overwrite?: boolean;
  maxWait?: number;
  json?: boolean;
}

/** True when `--json` stands on the line, also when the line is wrong and commander has given up on it. */
const wantsJson = (argv: string[]): boolean => {
  const end = argv.indexOf("--");
  return (end < 0 ? argv : argv.slice(0, end)).includes("--json");
};
/** These print a list with an entry for each job, and so they do when nothing was sent. */
const LISTS = ["run", "convert", "jobs wait"];

/** What the Tab key offers. It asks without the key, and says nothing when something is wrong. */
const offer = async (argv: string[], program: Command, options: RunOptions, io: Io): Promise<void> => {
  const env = options.env ?? process.env;
  const client = new Novitora({
    apiKey: null,
    ...(env.NOVITORA_BASE_URL ? { baseURL: env.NOVITORA_BASE_URL } : {}),
    userAgent: `novitora-cli/${VERSION}`,
    telemetry: wantsTelemetry(env),
    ...options.client,
  });
  io.stdout(await complete(program, argv, client, env, options.signal ?? new AbortController().signal));
};

/** Runs the command line and gives its exit code; it never ends the process itself. */
export const run = async (argv: string[], options: RunOptions = {}): Promise<number> => {
  // Where a caller hands the text over, nobody types.
  const { stdout } = processIo.isTerminal;
  const isTerminal = options.io?.stdin ? { stdin: false, stdout } : processIo.isTerminal;
  const io: Io = { ...processIo, isTerminal, ...options.io };
  const pipe = new PipedFile(io);
  const heard: Heard = { command: [] };
  let code: number = EXIT_OK;
  let access: Access | undefined;
  const program = buildProgram(
    options,
    io,
    pipe,
    heard,
    (one) => {
      code = one;
    },
    (one) => {
      access = one;
    },
  );
  /** The answer to a line that has failed as a whole, for whoever asked for JSON. */
  const tellJson = (error: NonNullable<Result["error"]>) => {
    if (!wantsJson(argv)) return;
    const answer = LISTS.includes(heard.command.join(" ")) ? [{ ...blankResult(), error }] : { error };
    io.stdout(`${jsonOf(answer)}\n`);
  };
  try {
    if (argv[0] === "__complete") await offer(argv.slice(1), program, options, io).catch(() => {});
    else await program.parseAsync(argv, { from: "user" });
    return code;
  } catch (error) {
    if (options.signal?.aborted) {
      say(io, "stopped.");
      tellJson({ message: "Stopped.", code: "stopped", param: null, request_id: null });
      return EXIT_STOPPED;
    }
    if (error instanceof CommanderError) {
      if (error.exitCode === 0) return EXIT_OK;
      const message = oneLine(error.message.replace(/^error: /, ""));
      tellJson({ message, code: "wrong_command", param: null, request_id: null });
      return EXIT_USAGE;
    }
    const told = describe(error);
    tellJson(told);
    if (error instanceof UsageError) {
      say(io, error.message);
      return EXIT_USAGE;
    }
    sayError(io, "", told);
    const hint = hintFor(access, error);
    if (hint) say(io, hint);
    return exitOf(error);
  } finally {
    await pipe.remove();
  }
};

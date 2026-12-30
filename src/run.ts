// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHmac, randomUUID } from "node:crypto";
import { dirname, extname, resolve } from "node:path";
import {
  APIError,
  hasEnded,
  type Job,
  JobFailedError,
  NotFoundError,
  type Novitora,
  NovitoraError,
  type NovitoraEvent,
} from "@novitora/sdk/node";
import { Budget, type Hold, meansOf, mostOf, type Price } from "./cost.js";
import { inLanes, jobsNamed, type Known, thoseMaybeHere } from "./earlier.js";
import { infoOf, jsonOf, keyOf, oneLine, plain, type Source, UsageError } from "./inputs.js";
import { Door, type Patience, sleep } from "./patience.js";
import type { Ends, PipedFile } from "./pipe.js";
import {
  type Fields,
  fieldsOf,
  type Plan,
  planTasks,
  type RunFlags,
  type Schema,
  shapeOf,
  type Task,
  type Tool,
  toolOf,
} from "./plan.js";
import { Progress } from "./progress.js";
import { type Line, RunRecord, withoutLinks } from "./record.js";
import {
  checkFolder,
  checkFree,
  goalsOf,
  isWhole,
  pipeJob,
  placesOf,
  putBack,
  resultsHere,
  saveJob,
} from "./results.js";
import { PACE, type Pace, Settling } from "./watch.js";
import { bytes, count, plural } from "./words.js";

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
/** The command line itself is wrong, and nothing was sent. */
export const EXIT_USAGE = 2;
/** The key, the credits or a limit of the account. */
export const EXIT_REFUSED = 3;
/** `--max-wait` is over, and the job goes on. */
export const EXIT_NOT_READY = 4;
/** What a shell expects after Ctrl-C. */
export const EXIT_STOPPED = 130;

export interface Io extends Ends {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  stdin: () => Promise<string>;
  /** What somebody types while a command waits. */
  lines?: (signal: AbortSignal) => AsyncIterable<string>;
  /** The width of the terminal behind `stderr`, or undefined where a line cannot renew itself, such as in a log. */
  width?: () => number | undefined;
}

export interface Context {
  client: Novitora;
  /** Mixed into the names of the work: the API key, or what stands for it when somebody signed in. */
  workSecret: string;
  /** What helps with an error of this key. */
  hint: (error: unknown) => string | undefined;
  io: Io;
  env: Record<string, string | undefined>;
  cwd: string;
  signal: AbortSignal;
  /** Another pace for `--watch`, for tests. */
  pace?: Pace;
  /** What `-` stands for among the files. */
  pipe: PipedFile;
  /** Gets every event of the client, once somebody wants them. */
  hear?: (event: NovitoraEvent) => void;
  restore?: Restore | undefined;
  nothingFound?: ((text: string) => void) | undefined;
}

/** The files of a job that an earlier run has done, by the names that they have, and where a copy of each lies. */
export type Restore = (line: Line) => Promise<{ name: string; path: string }[] | undefined>;

interface Copy {
  line: Line;
  files: { name: string; path: string }[];
}

/** One entry of `--json`: one job. */
export interface Result {
  inputs: string[];
  job_id: string | null;
  /** The job's status, or `not_started`. */
  status: string;
  outputs: string[];
  data: unknown;
  /** What the job cost, also when an earlier run paid for it. */
  credits: number | null;
  warnings: unknown[];
  /** How big its files are together. Null when nobody knows, as with a link that was not read. */
  input_bytes: number | null;
  /** How big its results are together. Null when it made none. */
  output_bytes: number | null;
  /** True when nothing was sent, because the file of `--record` says that it is done. */
  from_record: boolean;
  error: { message: string; code: string | null; param: string | null; request_id: string | null } | null;
}

const optionsOf = (fields: Fields): (readonly [string, string])[] =>
  Object.entries(fields)
    .map(([name, value]) => [name, typeof value === "object" ? JSON.stringify(value) : String(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));

/**
 * Names a piece of work: the tool, its options and what the files are, never where they lie or when they changed. It is
 * the repeat key and the reference of the job, so a second run finds what the first one did. The API key, or the
 * secret of the sign-in, is mixed in, because a reference can be read in the list of jobs and an option can be a password.
 */
const nameOfWork = async (secret: string, tool: string, fields: Fields, { files }: Task): Promise<string> => {
  const parts: unknown[] = [];
  for (const [field, source] of files) parts.push([field, ...(await source.identity())]);
  const work = JSON.stringify([tool, optionsOf(fields), parts]);
  return `cli-${createHmac("sha256", secret).update(work).digest("hex")}`;
};

export const describe = (error: unknown): NonNullable<Result["error"]> => {
  const { code, param, requestId } = error as { code?: unknown; param?: unknown; requestId?: unknown };
  const text = (value: unknown) => (error instanceof NovitoraError && typeof value === "string" ? value : null);
  if (error instanceof UsageError)
    return { message: error.message, code: "wrong_command", param: null, request_id: null };
  return {
    message: error instanceof Error ? error.message : String(error),
    code: text(code),
    param: text(param),
    request_id: text(requestId),
  };
};

/** An entry of `--json` before its job has begun. */
export const blankResult = (inputs: string[] = []): Result => ({
  inputs,
  job_id: null,
  status: "not_started",
  outputs: [],
  data: null,
  credits: null,
  warnings: [],
  input_bytes: null,
  output_bytes: null,
  from_record: false,
  error: null,
});

/** A line about the work. */
export const say = (io: Io, text: string): void => io.stderr(`novitora: ${oneLine(plain(text))}\n`);

/** Where a result is. Only `--json` shows a folder with a line break in its name as it is. */
export const printPath = (io: Io, path: string): void => io.stdout(`${oneLine(path)}\n`);

export const sayError = (io: Io, about: string, error: NonNullable<Result["error"]>): void =>
  say(io, `${about}${error.message}${error.request_id ? ` (request ${error.request_id})` : ""}`);

/** Thrown when `--max-wait` is over. */
export class NotReadyError extends NovitoraError {
  constructor(seconds = 0) {
    super(`It is not ready after ${plural(seconds, "second")}.`);
  }
}

// A job that has started can end with some of the same codes as a request that is turned away.
const hasCode = (error: unknown, codes: string[]): boolean => codes.includes((error as { code?: string }).code ?? "");

const isRefused = (error: unknown): boolean =>
  (error instanceof APIError && [401, 403, 429].includes(error.status)) ||
  hasCode(error, [
    "insufficient_credits",
    "spending_cap_reached",
    "upload_limit_reached",
    "sign_in_ended",
    "keychain_unavailable",
  ]);

export const exitOf = (error: unknown): number =>
  isRefused(error) ? EXIT_REFUSED : error instanceof NotReadyError ? EXIT_NOT_READY : EXIT_FAILED;

/** Every other file would hear the same, so it is not even sent. */
const isForAll = (error: unknown): boolean =>
  isRefused(error) ||
  hasCode(error, [
    "unknown_option",
    "invalid_option",
    "missing_option",
    "no_longer_offered",
    "temporarily_unavailable",
    "sign_in_unreachable",
    // The disk is full, or takes nothing.
    "ENOSPC",
    "EDQUOT",
    "EROFS",
  ]);

/** The first file of a job stands for it, whatever the plan is. A web page has none. */
const firstOf = ({ files }: Task): Source | undefined => files[0]?.[1];

/** The files of a job are deleted after a day, and the same work needs a new job then. */
const isGone = (job: Job): boolean =>
  job.outputs.some(({ status }) => status === "deleted") ||
  (job.output_count === 0 && Date.parse(job.expires_at ?? "") <= Date.now());

/** How long a run waits for a network that is away. With `--watch` it has no end: a night is nothing special there. */
const LONGEST_BREAK_MS = 5 * 60_000;

const sumOf = (sizes: number[]): number | null => {
  if (sizes.length === 0) return null;
  const sum = sizes.reduce((all, one) => all + one, 0);
  return Number.isFinite(sum) ? sum : null;
};

/** How big files are together. Null when there is none, and when one of them is not there or lies elsewhere. */
const sizeOf = async (paths: (string | undefined)[]): Promise<number | null> => {
  const infos = await Promise.all(paths.map((path) => (path === undefined ? undefined : infoOf(path))));
  return sumOf(infos.map((info) => info?.size ?? Number.NaN));
};

const isFree = (path: string, overwrite: boolean): Promise<boolean> =>
  checkFree(path, overwrite).then(
    () => true,
    () => false,
  );

/** What `--max-credits` leaves is not enough for this file. */
class TooLittleLeftError extends NovitoraError {}

/** Refuses flags that do not go together. */
const checkFlags = (flags: RunFlags, texts: string[]): void => {
  const against = (flag: string, others: [isGiven: unknown, name: string][], why: string) => {
    const other = others.find(([isGiven]) => isGiven);
    if (other) throw new UsageError(`${flag} does not go with ${other[1]}: ${why}`);
  };
  // It would hold nothing back.
  if (flags.exclude?.some((one) => one.trim() === ""))
    throw new UsageError("--exclude is empty. Is a variable not set?");
  if (flags.record !== undefined) {
    if (flags.record.trim() === "") throw new UsageError("--record is empty. Is a variable not set?");
    against("--record", [[!flags.wait, "--no-wait"]], "it writes down how each file ended.");
    against("--record", [[flags.out === "-", "--out -"]], "what went into a pipe is not here the next time.");
  }
  if (!flags.watch) return;
  against(
    "--watch",
    [
      [!flags.wait, "--no-wait"],
      [flags.maxWait !== undefined, "--max-wait"],
    ],
    "it waits for each result.",
  );
  against("--watch", [[flags.json, "--json"]], "a list has an end. --record writes a line for each file.");
  against("--watch", [[flags.together, "--together"]], "nobody knows when all files are there.");
  against("--watch", [[flags.again, "--again"]], "it converts what is new, and that once.");
  if (texts.length === 0 || texts.some((text) => /^(-$|https?:\/\/|(file|job)_[A-Za-z0-9]+$)/i.test(text)))
    throw new UsageError("--watch looks at folders and patterns. Say which.");
};

export const runTool = async (name: string, texts: string[], flags: RunFlags, context: Context): Promise<number> => {
  const { client, cwd, signal } = context;
  // The library writes its own lines then, and one that renews itself would run into them.
  const isLogged = context.env.NOVITORA_LOG?.trim().toLowerCase() === "debug";
  const progress = new Progress(isLogged ? { ...context.io, width: () => undefined } : context.io);
  context.hear = (event) => progress.hear(event);
  const io = progress.around(context.io);
  const said = new Set<string>();
  // With --watch each look finds the same again, or one file more of the same kind.
  const warn = (text: string) => {
    const kind = text.replace(/[\d,]+/g, "");
    if (said.has(kind)) return;
    if (flags.watch) said.add(kind);
    say(io, text);
  };
  checkFlags(flags, texts);
  if (flags.options === "-" && texts.includes("-"))
    throw new UsageError(
      "Only one thing can come through the pipe: a file or the options. Give the other one by its path or with --option.",
    );
  const fields = await fieldsOf(flags, context.env, io.stdin);
  const tool = await toolOf(client, name, fields, signal);
  // `jpeg` is the same work as `jpg`: asked with a format, the API gives the one name that it has.
  const formats = (tool.input_schema as Schema).properties?.to?.enum;
  if (fields.to && formats?.length === 1) fields.to = formats[0];
  const path = flags.record === undefined ? undefined : resolve(cwd, flags.record);
  const skip = new Set(path === undefined ? [] : [path, `${path}.lock`].map(keyOf));
  const plan = await planTasks(tool, fields, texts, flags, context, warn, skip);
  if (flags.watch && tool.returns_files && !plan.out.folder)
    throw new UsageError("--watch needs a folder for the results: say it with --out.");
  // Whatever is wrong with the files is told before the record is made.
  const first = await plan.look();
  if (first.sources.some(({ shown }) => shown === "-"))
    plan.checkFirst(first.sources, tool.returns_files && !fields.reference && !plan.out.pipe);
  const isIdle = context.nothingFound !== undefined && plan.lacksFiles(first.sources);
  if (!isIdle) await context.pipe.read(tool.max_file_size, signal);
  let record = flags.watch ? RunRecord.inMemory() : undefined;
  if (path !== undefined) record = await RunRecord.open(path, { isReader: flags.dryRun === true, warn, signal });
  const run = new Run(tool, fields, flags, plan, record, progress, { ...context, io });
  try {
    if (flags.watch && !flags.dryRun) await run.watch(first.sources);
    else if (!isIdle) await run.takeUp(first.sources, first.left);
    return run.end();
  } finally {
    progress.stop();
    await record?.close();
  }
};

/** One run of a tool on files. With `--watch` it takes up new ones for as long as it goes on. */
class Run {
  private readonly results = new Map<Task, Result>();
  private readonly jobs = new Map<string, Known>();
  private readonly budget: Budget | undefined;
  private readonly door: Door;
  private readonly patience: Patience;
  /** What this run wrote, as `keyOf`, so that no result replaces another. */
  private readonly claimed = new Set<string>();
  /** The files that have their result or are at work, and where it goes. */
  private readonly settled = new Map<Source, string[]>();
  private readonly sourceAt = new Map<string, Source>();
  private readonly busy = new Set<string>();
  /** The work under way for each name, while there is a budget. */
  private readonly turns = new Map<string, Promise<void>>();
  private readonly prices = new Map<string, Promise<{ price: Price; most: number }>>();

  private total = 0;
  private done = 0;
  /** Results that were here before this run, and those that only the record knows. */
  private kept = 0;
  private recorded = 0;
  private unsent = 0;
  private goesOn = 0;
  private isAllFixed = true;
  private isHopeless = false;
  private isOverBudget = false;
  private hint: string | undefined;
  /** One exit code for each file that did not work out. */
  private readonly ends = new Map<number, number>();

  constructor(
    private readonly tool: Tool,
    private readonly fields: Fields,
    private readonly flags: RunFlags,
    private readonly plan: Plan,
    private readonly record: RunRecord | undefined,
    private readonly progress: Progress,
    private readonly context: Context,
  ) {
    const { client, signal } = context;
    this.budget = flags.maxCredits === undefined ? undefined : new Budget(flags.maxCredits);
    // One file alone says at once what is in the way, and whoever called decides. A folder waits, see `takeUp`.
    this.patience = { longestPause: 0, longestBreak: 0 };
    this.door = new Door(
      // A call with the key, because a sign-in may have to be renewed first, by a server that can be away too.
      () => client.account.get({ signal, retries: false, timeout: 15_000 }),
      this.patience,
      (text) => this.tell(text),
      progress,
      signal,
    );
  }

  private tell(text: string): void {
    say(this.context.io, text);
  }

  private nameOf = (task: Task): Promise<string> =>
    nameOfWork(this.context.workSecret, this.tool.name, this.fields, task);

  /** Keeps looking, and works on what is new or has changed as soon as it has stopped growing. */
  async watch(first: Source[]): Promise<void> {
    const { signal, pace = PACE } = this.context;
    const settling = new Settling(pace.still);
    const works = new Set<Promise<void>>();
    let failure: unknown;
    let sources = first;
    this.progress.idle = "looking for new files";
    this.progress.start();
    this.tell("Looking for new files. Ctrl-C stops it.");
    const isOver = () => signal.aborted || this.isHopeless || this.isOverBudget || failure !== undefined;
    let began = performance.now();
    while (!isOver()) {
      const ready = await settling.ready(sources, (path) => this.busy.has(path));
      if (ready.length > 0) {
        const work = this.takeUpEach(ready, settling)
          .catch((error) => {
            failure ??= error;
          })
          .finally(() => works.delete(work));
        works.add(work);
      }
      // A slow drive is not kept busy with looking alone.
      await sleep(Math.max(pace.look, 5 * (performance.now() - began)), signal);
      if (isOver()) break;
      began = performance.now();
      ({ sources } = await this.plan.look().catch((error) => {
        // A drive or a network that is away for a while.
        if (signal.aborted || isRefused(error)) throw error;
        return { sources: [] };
      }));
    }
    await Promise.all(works);
    if (failure !== undefined && !signal.aborted) throw failure;
  }

  /** Takes up new files together. When two of them do not go together, each comes alone, and those that fit are done. */
  private async takeUpEach(sources: Source[], settling: Settling): Promise<void> {
    const paths = sources.map(({ path }) => path as string);
    for (const path of paths) this.busy.add(path);
    const takeUp = async (some: Source[]): Promise<void> => {
      try {
        await this.takeUp(some, 0);
      } catch (error) {
        if (!(error instanceof UsageError)) throw error;
        if (some.length > 1) for (const one of some) await takeUp([one]);
        else {
          this.total++;
          this.progress.total++;
          this.fail(error);
        }
      }
    };
    try {
      await takeUp(sources);
      for (const path of this.locked.splice(0)) settling.again(path);
    } finally {
      for (const path of paths) this.busy.delete(path);
    }
  }
  /** Files that another program held at that moment. */
  private readonly locked: string[] = [];

  /** Finds out what is done already, says what the rest will cost, and does it. */
  async takeUp(sources: Source[], leftBefore: number): Promise<void> {
    const { flags, plan, context } = this;
    const { signal, restore } = context;
    const isFirst = this.total === 0;
    for (const { path } of sources) this.forget(path);

    // The record knows more than the API: also what was done with another key, and what was moved away long ago.
    const asked = plan.tasksOf(sources);
    if (asked.length > 1 || flags.watch) {
      this.patience.longestPause = flags.maxWait === undefined ? Number.POSITIVE_INFINITY : flags.maxWait * 1000;
      this.patience.longestBreak = flags.watch ? Number.POSITIVE_INFINITY : LONGEST_BREAK_MS;
    }
    const lines = await this.linesOf(asked);
    const byRecord = new Map(asked.map((task, at) => [firstOf(task), lines[at]]));
    const unknown = asked.filter((_, at) => !lines[at]);

    const found = await this.findEarlier(unknown);
    const isHere = new Set([...found.values()].flatMap(({ paths }) => paths.map(keyOf)));
    /** The results of each line that still lie there. */
    const saved = new Map<Line, string[]>();
    for (const line of lines) {
      if (!line) continue;
      const paths = await this.pathsHere(line);
      saved.set(line, paths);
      // What is kept elsewhere was made in another folder, or in this one before it was emptied: there nothing is a result.
      if (restore) continue;
      const own = new Set(line.inputs.map(({ path }) => keyOf(path)));
      for (const path of paths) if (!own.has(keyOf(path))) isHere.add(keyOf(path));
    }
    const own = sources.filter(({ path }) => !path || !isHere.has(keyOf(path)));
    const left = leftBefore + sources.length - own.length;
    if (left > 0) this.tell(`${plural(left, "file")} left out: an earlier run made ${left === 1 ? "it" : "them"}.`);
    plan.check([...this.settled.keys(), ...own]);

    const stays = await this.findPlaces(own, found);
    const around = [...this.settled.keys()];
    const wanted = new Set<Source | undefined>(own);
    // A tool that makes something out of words alone has no file, and its line counts as well.
    for (const [one, line] of byRecord)
      if (line && (sources.length === 0 || wanted.has(one)))
        if (!restore || flags.dryRun || line.outputs.length === 0) stays.set(one, saved.get(line) ?? []);
    const tasks = plan
      .tasksOf([...around, ...own], new Map([...this.settled, ...stays]))
      .filter((task) => wanted.has(firstOf(task)) || task.files.length === 0 || around.length === 0);

    // Before anything else is waited for: another look must not give the same names.
    for (const task of flags.watch ? tasks : []) {
      const first = firstOf(task) as Source;
      this.settled.set(first, stays.get(first) ?? [shapeOf(task)]);
      this.sourceAt.set(first.path as string, first);
    }
    await this.weigh(tasks);
    /** What was done in an earlier run, and only has to be put in its place. */
    const copies = new Map<Task, Copy>();
    if (restore)
      await inLanes(tasks, flags.concurrency, async (task) => {
        const line = byRecord.get(firstOf(task));
        if (!line || stays.has(firstOf(task)) || task.place.pipe || signal.aborted) return;
        // A store that fails is one that has nothing.
        const files = await restore(line).catch(() => undefined);
        if (files && (await isWhole(files, line.outputs))) copies.set(task, { line, files });
      });
    const isOpen = (task: Task) => !stays.has(firstOf(task));
    const open = tasks.filter(isOpen);
    if (this.tool.returns_files && flags.wait) {
      const folders = open.flatMap(({ place }) =>
        place.pipe ? [] : [place.file === undefined ? place.folder : dirname(place.file)],
      );
      for (const folder of new Set(folders)) await checkFolder(folder);
    }
    this.total += tasks.length;
    const kept: [Task, Job][] = [];
    for (const task of tasks) {
      const first = firstOf(task);
      this.isAllFixed &&= task.isFixed;
      const result = this.resultOf(task);
      if (isOpen(task)) continue;
      const line = byRecord.get(first);
      const job = found.get(first)?.job;
      if (line) {
        this.believe(result, line);
      } else if (job) {
        this.note(task, job);
        this.kept++;
        kept.push([task, job]);
      }
      await this.give(task, stays.get(first) ?? []);
      if (line && !flags.dryRun) this.giveData(result.data);
    }
    if (!flags.dryRun) for (const [task, job] of kept) await this.writeLine(task, job, this.resultOf(task).outputs);

    const copied = open.filter((task) => copies.has(task));
    const fresh = open.filter((task) => !copies.has(task));
    if (flags.dryRun || (isFirst && open.length > 1)) await this.sayCost(fresh);
    if (flags.dryRun) return this.showNames(open);
    this.progress.kept = this.kept + this.recorded;
    this.progress.total += open.length;
    if (open.length > 1) this.progress.start();
    // What costs nothing first: it does not wait for the others, and a full disk shows before anything is paid.
    for (const some of [copied, fresh])
      await inLanes(some, flags.concurrency, async (task) => {
        if (!signal.aborted)
          await this.inLane(() => this.inTurn(task, () => this.work(task, found.get(firstOf(task)), copies.get(task))));
        if (flags.watch) this.results.delete(task);
      });
  }

  /** Takes over what the record says about a file. */
  private believe(result: Result, { status, job_id, credits, data = null, warnings = [] }: Line): void {
    Object.assign(result, { status, job_id, credits, data, warnings, from_record: true });
    this.recorded++;
  }

  /** A file that has changed is new work, and its last result is not in the way of the next one. */
  private forget(path: string | undefined): void {
    const before = path === undefined ? undefined : this.sourceAt.get(path);
    if (!before) return;
    for (const one of this.settled.get(before) ?? []) this.claimed.delete(keyOf(one));
    this.settled.delete(before);
  }

  // With --watch several looks work at the same time, and share the lanes.
  private free: number | undefined;
  private readonly queue: (() => void)[] = [];
  private async inLane(work: () => Promise<void>): Promise<void> {
    this.free ??= this.flags.concurrency;
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.queue.push(resolve));
    this.progress.running++;
    try {
      await work();
    } finally {
      this.progress.running--;
      const next = this.queue.shift();
      if (next) next();
      else this.free++;
    }
  }

  /** Two equal files are one job. With a budget the second waits for the first, and finds a job that is paid already. */
  private async inTurn(task: Task, work: () => Promise<void>): Promise<void> {
    // What cannot be read is told about by the work itself.
    const name = this.budget && task.isFixed ? await this.nameOf(task).catch(() => undefined) : undefined;
    if (name === undefined) return work();
    const next = async () => {
      if (!this.context.signal.aborted) await work();
    };
    const own = (this.turns.get(name) ?? Promise.resolve()).then(next, next);
    this.turns.set(name, own);
    try {
      await own;
    } finally {
      if (this.turns.get(name) === own) this.turns.delete(name);
    }
  }

  private resultOf(task: Task): Result {
    const known = this.results.get(task);
    if (known) return known;
    const result = blankResult(task.files.map(([, one]) => one.shown));
    this.results.set(task, result);
    return result;
  }

  private note(task: Task, { id, status, data, credits, warnings, inputs, input_count }: Job): void {
    const result = this.resultOf(task);
    Object.assign(result, { job_id: id, status, data, credits, warnings });
    const sizes = inputs.map(({ size }) => size ?? Number.NaN);
    // Of a link only the job knows the size, and of very many files it names only the first.
    if (result.input_bytes === null && sizes.length === input_count) result.input_bytes = sumOf(sizes);
  }

  /** Paths say what they are. Facts of several files do not, so those come as the list that `--json` prints. */
  private get printsList(): boolean {
    const { json, wait, watch } = this.flags;
    return json === true || (wait && !this.tool.returns_files && this.total > 1 && !watch);
  }

  /** Before anything is saved: a result can take the place of its own file. */
  private async weigh(tasks: Task[]): Promise<void> {
    await inLanes(tasks, 32, async (task) => {
      this.resultOf(task).input_bytes = await sizeOf(task.files.map(([, { path }]) => path));
    });
  }

  private async give(task: Task, paths: string[]): Promise<void> {
    const result = this.resultOf(task);
    result.outputs = paths;
    if (paths.length > 0 && !this.flags.dryRun) result.output_bytes = await sizeOf(paths);
    if (!this.printsList) for (const path of paths) printPath(this.context.io, path);
  }

  /** What a tool found that makes no files. */
  private giveData(data: unknown): void {
    if (!this.tool.returns_files && !this.printsList) this.context.io.stdout(`${jsonOf(data)}\n`);
  }

  // --- What is done already

  /** What a line of the record says about a job: what the files are, and where they were. It never has a link. */
  private async workOf(task: Task, record: RunRecord): Promise<Pick<Line, "tool" | "options" | "inputs">> {
    const [main] = task.files;
    const inputs: Line["inputs"] = [];
    for (const [field, source] of task.files) {
      const isId = source.name === undefined && source.fixed;
      const [name = "", sha256 = ""] = source.name === undefined ? [] : await source.identity();
      const path = source.path ?? (source.fixed ? source.shown : "a link");
      inputs.push({ path, ...(field === main?.[0] ? {} : { field }), name: isId ? source.shown : name, sha256 });
    }
    return { tool: this.tool.name, options: record.fingerprintOf(JSON.stringify(optionsOf(this.fields))), inputs };
  }

  private async linesOf(tasks: Task[]): Promise<(Line | undefined)[]> {
    const { record, flags, context } = this;
    if (!record) return tasks.map(() => undefined);
    const works = new Map<Task, Awaited<ReturnType<Run["workOf"]>>>();
    await inLanes(tasks, flags.concurrency, async (task) => {
      // What stands behind a link can have changed, and --again asks for new jobs. A file that cannot be read is told about when its turn comes.
      if (context.signal.aborted || !task.isFixed) return;
      const work = await this.workOf(task, record).catch(() => undefined);
      if (work) works.set(task, work);
    });
    context.signal.throwIfAborted();
    return await record.linesOf(
      tasks.map((task) => works.get(task)),
      { isAnywhere: context.restore !== undefined },
    );
  }

  /** The results that a line names and that still lie there. */
  private async pathsHere({ outputs }: Line): Promise<string[]> {
    const infos = await Promise.all(outputs.map(({ path }) => infoOf(path)));
    return outputs.filter(({ size }, at) => infos[at]?.size === size).map(({ path }) => path);
  }

  private async writeLine(
    task: Task,
    job: Job | undefined,
    paths: string[],
    error?: NonNullable<Result["error"]>,
    sent?: Pick<Line, "tool" | "options" | "inputs">,
  ): Promise<void> {
    if (!this.record) return;
    const unread = () => ({
      tool: this.tool.name,
      options: "",
      inputs: task.files.map(([, { shown }]) => ({ path: shown, name: "", sha256: "" })),
    });
    const work = sent ?? (await this.workOf(task, this.record).catch(unread));
    // What was found behind a link can name it. What was found in a file is told the next time as it was.
    const data = task.hasLink ? withoutLinks(job?.data ?? null) : job?.data;
    const sizes = await Promise.all(paths.map(async (path) => (await infoOf(path))?.size ?? 0));
    await this.record.write({
      at: `${new Date().toISOString().slice(0, 19)}Z`,
      ...work,
      status: error ? "failed" : "succeeded",
      outputs: paths.map((path, at) => ({ path, size: sizes[at] as number })),
      ...(error || (this.tool.returns_files && !data) ? {} : { data: data ?? null }),
      job_id: job?.id ?? null,
      credits: job?.credits ?? null,
      warnings: job?.warnings ?? [],
      error: error ? { code: error.code, message: error.message } : null,
    });
  }

  /**
   * What earlier runs of the same command made: the jobs, and the paths of their results that are here. The job's record
   * proves it: the same bytes and options, and files of the right name and size. So a run that was stopped goes on,
   * without sending or paying anything again.
   */
  private async findEarlier(tasks: Task[]): Promise<Map<Source | undefined, { job: Job; paths: string[] }>> {
    const { flags, tool, context, door } = this;
    const { client, signal } = context;
    const found = new Map<Source | undefined, { job: Job; paths: string[] }>();
    if (this.fields.reference || tasks.length === 0) return found;
    const canBeHere = tool.returns_files && !this.plan.out.pipe;
    const maybeHere = canBeHere ? await thoseMaybeHere(tasks) : new Set<Task>();
    // One file whose result is not here asks nothing: when its job is there already, the start says so.
    const needsAll = tasks.length > 1 || flags.dryRun || this.budget !== undefined;
    const names = new Map<Task, string>();
    await inLanes(needsAll ? tasks : [...maybeHere], flags.concurrency, async (task) => {
      // A file that cannot be read is told about with the others, when its turn comes.
      const name = signal.aborted ? undefined : await this.nameOf(task).catch(() => undefined);
      if (name !== undefined) names.set(task, name);
    });
    if (names.size === 0) return found;
    const known = await jobsNamed(
      new Set(names.values()),
      // A result can be older than its last job by the clock of this machine, so all records count then.
      {
        oldest: maybeHere.size > 0 ? 0 : Date.now(),
        tool: tool.name,
        lanes: flags.concurrency,
        isNeeded: maybeHere.size > 0,
      },
      context,
      (work) => door.through(work),
    );
    for (const [name, one] of known) this.jobs.set(name, one);
    await inLanes(tasks, flags.concurrency, async (task) => {
      const job = known.get(names.get(task) ?? "")?.made;
      if (!job || signal.aborted || !canBeHere) return;
      const { paths } = maybeHere.has(task)
        ? await door.through(() => resultsHere(client, job, task, placesOf(task).flat(), signal))
        : { paths: [] };
      // The list of jobs leaves out what the tool found.
      const isShown = paths.length > 0 && (flags.json === true || (this.record !== undefined && tool.returns_data));
      const whole = isShown ? await door.through(() => client.jobs.get(job.id, {}, { signal })).catch(() => job) : job;
      found.set(firstOf(task), { job: whole as Job, paths });
    });
    return found;
  }

  /** The results that stay as they are. The surest places of all first, so that nobody takes that of another file. */
  private async findPlaces(
    own: Source[],
    found: Map<Source | undefined, { job: Job; paths: string[] }>,
  ): Promise<Map<Source | undefined, string[]>> {
    const { flags, plan, context } = this;
    const stays = new Map<Source | undefined, string[]>();
    const claimed = new Set(this.claimed);
    if (!flags.wait || flags.again || found.size === 0) return stays;
    const before = plan.tasksOf(own).filter((task) => found.get(firstOf(task))?.paths.length);
    for (const at of [0, 1, 2]) {
      for (const task of before) {
        const job = found.get(firstOf(task))?.job;
        const places = placesOf(task)[at];
        // Asked to replace it, the same job gives its files once more. When they are gone that would cost again. A link
        // is read anew in any case, because nobody can know whether it has changed.
        if (!job || !places || stays.has(firstOf(task))) continue;
        if (flags.overwrite && !(isGone(job) && task.isFixed)) continue;
        const { whole } = await this.door.through(() =>
          resultsHere(context.client, job, task, places, context.signal, claimed),
        );
        if (!whole) continue;
        stays.set(firstOf(task), whole);
        for (const path of whole) claimed.add(keyOf(path));
      }
    }
    return stays;
  }

  /** The job that does this work already, or has done it and still has its files. */
  private async jobFor(task: Task): Promise<Job | undefined> {
    if (!task.isFixed || this.jobs.size === 0) return undefined;
    const known = this.jobs.get(await this.nameOf(task));
    return known?.made && !isGone(known.made) ? known.made : known?.open;
  }

  // --- What it costs

  /** The price of a tool, for `convert` that of the two formats. */
  private priceFor(task: Task): Promise<{ price: Price; most: number }> {
    const { tool, fields, context } = this;
    const source = firstOf(task);
    const name = source?.path ?? source?.shown ?? "";
    const from = String(fields.from_format ?? extname(name).slice(1).toLowerCase());
    const key = tool.name === "convert" && fields.to ? from : "";
    const usual = { price: tool.price, most: mostOf(tool.price, tool.max_run_seconds) };
    const known = this.prices.get(key);
    if (known) return known;
    const made =
      key === ""
        ? Promise.resolve(usual)
        : context.client.tools
            .get(tool.name, { to: String(fields.to), from_format: from }, { signal: context.signal })
            .then(({ price, max_run_seconds }) => ({ price, most: mostOf(price, max_run_seconds) }))
            // What cannot be converted fails free. Nor does a price say more than that of the tool then.
            .catch(() => usual);
    this.prices.set(key, made);
    return made;
  }

  /** One line before the first upload. It counts only what will start a new job. */
  private async sayCost(open: Task[]): Promise<void> {
    const { flags, context } = this;
    const names = new Set<string>();
    let least = 0;
    let files = 0;
    let size = 0;
    let isSized = true;
    await inLanes(open, flags.concurrency, async (task) => {
      if (context.signal.aborted || (await this.jobFor(task))) return;
      if (task.expected && flags.wait && !(await isFree(task.expected, flags.overwrite === true))) return;
      const name = await this.nameOf(task).catch(() => undefined);
      // Equal files with one name are one job. What cannot be read starts none.
      if (name === undefined || (task.isFixed && names.has(name))) return;
      names.add(name);
      files += task.files.length;
      for (const [, { path }] of task.files) {
        const own = path ? ((await infoOf(path))?.size ?? 0) : 0;
        size += own;
        if (!path) isSized = false;
      }
      const { price } = await this.priceFor(task);
      least += price.credits;
    });
    context.signal.throwIfAborted();
    if (names.size === 0) {
      if (flags.dryRun) this.tell("Nothing would be started, so nothing would be paid.");
      return;
    }
    const means = await context.client.account.get({ signal: context.signal }).then(meansOf, () => undefined);
    context.signal.throwIfAborted();
    const isTest = means?.isTest === true;
    const parts = [
      `${files === 0 ? plural(names.size, "job") : plural(files, "file")}${isSized && files > 0 ? `, ${bytes(size)}` : ""}.`,
    ];
    if (!isTest) parts.push(`At least ${plural(least, "credit")}.`);
    if (means?.text) parts.push(means.text);
    if (means && least > means.most) parts.push("That is not enough for all of them.");
    if (!isTest && flags.maxCredits !== undefined && least > flags.maxCredits)
      parts.push(`--max-credits stops it at ${count(flags.maxCredits)}.`);
    this.tell(parts.join(" "));
  }

  /** `--dry-run`: the names of all results, those that are here as well, and what would be in the way. */
  private async showNames(open: Task[]): Promise<void> {
    for (const task of open) {
      if (!this.tool.returns_files || !this.flags.wait || task.place.pipe) continue;
      const path = shapeOf(task);
      await this.give(task, [path]);
      if (!task.expected) continue;
      await checkFree(path, this.flags.overwrite === true).catch((error) => {
        this.resultOf(task).error = describe(error);
        this.fail(error);
      });
    }
  }

  // --- The work

  private fail(error: unknown, about = "", told = describe(error)): void {
    sayError(this.context.io, about, told);
    this.hint ??= this.context.hint(error);
    const code = exitOf(error);
    this.ends.set(code, (this.ends.get(code) ?? 0) + 1);
    this.progress.failed++;
  }

  private leave(task: Task, message: string): void {
    this.unsent++;
    this.progress.failed++;
    this.resultOf(task).error = { message, code: null, param: null, request_id: null };
  }

  private async work(task: Task, earlier: { job: Job; paths: string[] } | undefined, copy?: Copy): Promise<void> {
    const { flags, tool, fields, context, door } = this;
    const { client, io, signal } = context;
    const result = this.resultOf(task);
    const { inputs } = result;
    const about =
      inputs.length === 0 ? "" : `${inputs.length > 2 ? plural(inputs.length, "file") : inputs.join(", ")}: `;
    let job: Job | undefined;
    let reference: string | undefined;
    let hold: Hold | undefined;
    /** A start was sent, so there can be a job even when its answer never came. */
    let isSent = false;
    let isAlone = false;
    /** It waits for a job that something else had started. */
    let isPickedUp = false;
    /** The files of the job that are saved. When the network breaks off between two of them, they stay. */
    const saved = new Map<string, boolean>();
    let isWarned = false;
    let isLookedUp = false;
    /** What the record will say was sent. The file can be another one by the time the job has ended. */
    let sent: Awaited<ReturnType<Run["workOf"]>> | undefined;
    const update = (one: Job) => {
      job = one;
      this.note(task, one);
    };

    const start = async (): Promise<Job> => {
      // Once there is a job, its file is not needed any more.
      if (job) return client.wait(job, { signal, ...this.maxWait, onUpdate: update });
      const known = await this.jobFor(task);
      if (known) {
        // The work is under way or done. Asked for by its id, it needs no upload, whatever options it was started with.
        isPickedUp = true;
        try {
          if (!flags.wait) return known;
          const ended = await client.wait(known.id, { signal, ...this.maxWait, onUpdate: update });
          if (tool.returns_files || ended.data !== null) return ended;
        } catch (error) {
          if (!(error instanceof NotFoundError)) throw error;
        }
        if (reference) this.jobs.delete(reference);
        job = undefined;
      }
      if (this.budget && !hold) {
        const { price, most } = await this.priceFor(task);
        const own = Number(fields.max_credits ?? Number.POSITIVE_INFINITY);
        // Those that wait for their turn share what is left, those that run have their part already.
        const sharers = () => (flags.wait ? Math.min(flags.concurrency, this.waiting) : this.waiting);
        hold = await this.budget.take(price.credits, Math.min(most, own), sharers, isAlone, signal);
        if (!hold) throw new TooLittleLeftError(`--max-credits ${flags.maxCredits} leaves too little for it.`);
      }
      isPickedUp = false;
      const many = new Set(tool.file_fields.filter((one) => one.max_files > 1).map((one) => one.name));
      const input: Fields = { reference, ...fields, ...(hold ? { max_credits: hold.credits } : {}) };
      for (const [field, { value }] of task.files)
        input[field] = many.has(field) ? [...((input[field] as unknown[]) ?? []), value] : value;
      isSent = true;
      if (!flags.wait) return client.start(tool.name, input, options);
      return client.run(tool.name, input, { ...options, ...this.maxWait, onUpdate: update });
    };
    // What stands behind a link can have changed since the last run, so each run reads it anew.
    const options = { idempotencyKey: `cli-${randomUUID()}`, signal };

    const pay = (one: Job, cost: number): void => {
      if (!hold) return;
      hold.end(cost);
      if (task.isFixed && reference) this.jobs.set(reference, hasEnded(one) ? { made: one } : { open: one });
    };

    const attempt = async (): Promise<void> => {
      if (this.isHopeless && !job) {
        this.leave(task, "Not sent, because another file failed for a reason that holds for all.");
        return;
      }
      if (copy) {
        const paths = await putBack(copy.files, task.place, this.claimed);
        this.settle(task, paths);
        this.believe(result, copy.line);
        await this.give(task, paths);
        this.progress.done++;
        return;
      }
      if (flags.wait && !job) {
        let goals = task.expected === undefined ? [] : [task.expected];
        // Done anew, the same work gives the same files, and only the API can tell how some of them end.
        const before = earlier?.job;
        if (before && (!task.isFixed || isGone(before))) goals = await goalsOf(client, before, task.place, signal);
        for (const goal of goals) await checkFree(goal, flags.overwrite === true);
      }
      // A job that runs keeps its name, whatever has become of the file since.
      if (!job) {
        reference = await this.nameOf(task);
        if (task.isFixed) options.idempotencyKey = reference;
        if (this.record) sent = await this.workOf(task, this.record);
      }
      const ended = await start();
      if (!flags.wait) {
        update(ended);
        // Nobody waits for its end, so all that it may cost counts.
        pay(ended, hold?.credits ?? 0);
        if (!this.printsList) io.stdout(`${oneLine(plain(ended.id))}\n`);
        this.countDone();
        return;
      }
      if (!isWarned) for (const one of ended.warnings) this.tell(`${about}${one.message}`);
      isWarned = true;
      if (!hasEnded(ended)) throw new NotReadyError(flags.maxWait);
      pay(ended, ended.credits);
      if (task.place.pipe && (await pipeJob(client, ended, io, signal, (text) => this.tell(text)))) {
        this.countDone();
        return;
      }
      const isKnown = !flags.overwrite && earlier?.job.id === ended.id;
      const paths = await saveJob(client, ended, task.place, signal, { claimed: this.claimed, isKnown, saved });
      this.settle(task, paths);
      await this.give(task, paths);
      this.giveData(ended.data);
      this.countDone();
      await this.writeLine(task, ended, paths, undefined, sent).catch((error) => this.stopRecording(error));
    };

    try {
      for (;;) {
        try {
          await door.through(attempt);
          return;
        } catch (error) {
          const { code } = error as { code?: string };
          const isRunning = job !== undefined && !hasEnded(job);
          if (signal.aborted) {
            if (isRunning || (isSent && !job)) this.goesOn++;
            // The next run goes on with the job of a local file. Any other job is told about, or nobody would fetch it.
            if (task.isFixed || !reference) return;
            const own = fields.reference ? "" : ` --reference ${reference}`;
            if (job) this.tell(`${about}goes on as ${job.id}. Get it with: novitora jobs wait ${job.id}`);
            else this.tell(`${about}its job may go on. Look for it with: novitora jobs list${own}`);
            return;
          }
          // What was refused, and what failed, is free. Whatever may still run keeps its part of the budget.
          if (error instanceof JobFailedError || (!job && error instanceof APIError && error.status < 500)) {
            hold?.end(0);
            // The same work begins anew then, also when it was one that somebody else had started.
            if (reference && this.jobs.get(reference)?.open?.id === job?.id) this.jobs.delete(reference);
          }
          const isTooLittle =
            code === "max_credits_reached" && hold && hold.credits < Number(fields.max_credits ?? Infinity);
          if (isTooLittle && !isAlone) {
            // Its part was too small. It gets all that is left, once the others are done.
            hold = undefined;
            job = undefined;
            isAlone = true;
            continue;
          }
          if (code === "max_credits_reached" && isPickedUp) {
            // That was the number of an earlier run. This one has its own, and what it held is given back by now.
            hold = undefined;
            job = undefined;
            continue;
          }
          if (code === "idempotency_key_reused" && reference && !isLookedUp) {
            // The same work was started with another --max-credits, by a run that this one did not see.
            isLookedUp = true;
            const known = await jobsNamed(
              new Set([reference]),
              { oldest: 0, tool: tool.name, lanes: 1 },
              context,
              (work) => door.through(work),
            ).catch(() => new Map<string, Known>());
            const one = known.get(reference);
            if (one?.made ?? one?.open) {
              this.jobs.set(reference, one as Known);
              // Its part is given back. When that job is no use, a new one needs a new part.
              hold = undefined;
              continue;
            }
          }
          if (this.flags.watch && ["EBUSY", "EPERM", "ENOENT"].includes(code ?? "") && !job) {
            // Another program still has it open, or it is gone. Then the next look tells.
            this.locked.push(...task.files.flatMap(([, { path }]) => path ?? []));
            this.progress.total--;
            this.total--;
            return;
          }
          if (error instanceof TooLittleLeftError || isTooLittle) {
            this.isOverBudget = true;
            this.ends.set(EXIT_REFUSED, this.ends.get(EXIT_REFUSED) ?? 0);
            this.leave(task, `Not done, because --max-credits ${flags.maxCredits} leaves too little for it.`);
            return;
          }
          const told = describe(error);
          if (["job_canceled", "already_deleted", "idempotency_key_reused"].includes(told.code ?? ""))
            told.message += " To run it anew, pass --again.";
          else if (job && !(error instanceof JobFailedError))
            told.message += `${hasEnded(job) ? " The job is done and paid." : ""} Get the result with: novitora jobs wait ${job.id} --out <path>`;
          result.error = told;
          // The place that is taken can be that of the file itself.
          this.fail(error, told.message.startsWith(`${inputs[0]} `) ? "" : about, told);
          this.isHopeless ||= isForAll(error) || door.hasGivenUp;
          if (!(error instanceof NotReadyError))
            await this.writeLine(task, job, [], told, sent).catch((reason) => this.stopRecording(reason));
          return;
        }
      }
    } finally {
      // Whatever way it ended: others wait for what it holds. What nobody knows counts as spent.
      if (job && !hasEnded(job)) pay(job, hold?.credits ?? 0);
      hold?.end();
    }
  }

  private get maxWait(): { maxWait?: number } {
    return this.flags.maxWait === undefined ? {} : { maxWait: this.flags.maxWait * 1000 };
  }

  /** Files that have not begun, with those that begin now. */
  private get waiting(): number {
    return Math.max(1, this.progress.total - this.progress.done - this.progress.failed);
  }

  private countDone(): void {
    this.done++;
    this.progress.done++;
  }

  private settle(task: Task, paths: string[]): void {
    const first = firstOf(task);
    if (this.flags.watch && first && this.settled.has(first)) this.settled.set(first, paths);
  }

  /** Without its record the next run would pay again for what comes now. */
  private stopRecording(error: unknown): void {
    if (this.isHopeless) return;
    this.isHopeless = true;
    this.fail(error, "The record cannot be written: ");
  }

  // --- The end

  /** Says how it went, and gives the exit code. */
  end(): number {
    const { flags, context, kept, recorded, ends, unsent } = this;
    this.progress.stop();
    if (this.printsList) context.io.stdout(`${jsonOf([...this.results.values()])}\n`);
    if (recorded > 0) {
      const [is, it] = recorded === 1 ? ["is", "it"] : ["are", "them"];
      const where = flags.record === undefined ? "" : ` in ${flags.record}`;
      if (where) this.tell(`${plural(recorded, "file")} ${is} done already${where}, so nothing was sent for ${it}.`);
    }
    if (kept > 0) {
      const [were, them] = kept === 1 ? ["was", "it"] : ["were", "them"];
      this.tell(
        `${plural(kept, "result")} ${were} here already, so nothing was sent for ${them}. --again --overwrite makes ${them} anew.`,
      );
    }
    if (flags.dryRun) return ends.size > 0 ? EXIT_FAILED : EXIT_OK;
    const progress = `${count(this.done + kept + recorded)} of ${plural(this.total, "file")} ${flags.wait ? "done" : "started"}`;
    if (context.signal.aborted) {
      const next = flags.again
        ? "With --again the same command begins anew, and costs again"
        : `The same command goes on from here, ${this.isAllFixed ? "and nothing is paid twice" : "but it reads links anew, and that costs again"}`;
      const jobs =
        this.goesOn > 0 && this.isAllFixed && !flags.again
          ? ` ${plural(this.goesOn, "job")} ${this.goesOn === 1 ? "goes" : "go"} on without you.`
          : "";
      this.tell(`stopped, ${progress}.${jobs} ${next}.`);
      return EXIT_STOPPED;
    }
    const waiting = ends.get(EXIT_NOT_READY) ?? 0;
    const failed = [...ends.values()].reduce((sum, one) => sum + one, 0) - waiting;
    const parts = [
      progress,
      ...(failed > 0 ? [`${count(failed)} failed`] : []),
      ...(waiting > 0 ? [`${count(waiting)} not ready yet`] : []),
      ...(unsent > 0 && !this.isOverBudget ? [`${count(unsent)} not sent, because the answer would be the same`] : []),
      ...(unsent > 0 && this.isOverBudget ? [`${count(unsent)} not done`] : []),
    ];
    if (this.isOverBudget && this.budget)
      this.tell(
        `--max-credits is reached: ${count(this.budget.spent)} of ${count(this.budget.limit)} spent, and the rest is too little for what is left. The same command goes on from here, and may spend as much again.`,
      );
    if ((this.total > 1 || flags.watch) && parts.length > 1) this.tell(`${parts.join(", ")}.`);
    if (this.hint) this.tell(this.hint);
    return [EXIT_REFUSED, EXIT_FAILED, EXIT_NOT_READY].find((one) => ends.has(one)) ?? EXIT_OK;
  }
}

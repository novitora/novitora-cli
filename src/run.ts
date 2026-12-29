// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHmac, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  APIError,
  hasEnded,
  type Job,
  JobFailedError,
  type Novitora,
  NovitoraError,
  PermissionDeniedError,
} from "@novitora/sdk/node";
import { infoOf, keyOf, oneLine, pathsOf, type Source, UsageError } from "./inputs.js";
import type { Ends, PipedFile } from "./pipe.js";
import { type Fields, fieldsOf, planTasks, type RunFlags, type Schema, type Task, toolOf } from "./plan.js";
import { checkFolder, checkFree, goalsOf, pipeJob, placesOf, resultsHere, saveJob, stemOf } from "./results.js";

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
}

export interface Context {
  client: Novitora;
  apiKey: string;
  io: Io;
  env: Record<string, string | undefined>;
  cwd: string;
  signal: AbortSignal;
  /** What `-` stands for among the files. */
  pipe: PipedFile;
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
  error: { message: string; code: string | null; param: string | null; request_id: string | null } | null;
}

/**
 * Names a piece of work: the tool, its options and what the files are, never where they lie or when they changed. It is
 * the repeat key and the reference of the job, so a second run finds what the first one did. The API key is mixed in,
 * because a reference can be read in the list of jobs and an option can be a password.
 */
const nameOfWork = async (apiKey: string, tool: string, fields: Fields, { files }: Task): Promise<string> => {
  const parts: unknown[] = [];
  for (const [field, source] of files) parts.push([field, ...(await source.identity())]);
  const options = Object.entries(fields)
    .map(([name, value]) => [name, typeof value === "object" ? JSON.stringify(value) : String(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const work = JSON.stringify([tool, options, parts]);
  return `cli-${createHmac("sha256", apiKey).update(work).digest("hex")}`;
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
  error: null,
});

/** A line about the work. */
export const say = (io: Io, text: string): void => io.stderr(`novitora: ${oneLine(text)}\n`);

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
  hasCode(error, ["insufficient_credits", "spending_cap_reached", "upload_limit_reached"]);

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
    // The disk is full, or takes nothing.
    "ENOSPC",
    "EDQUOT",
    "EROFS",
  ]);

const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;

/** Does the work for every item, a few at the same time. */
const inLanes = async <T>(items: T[], lanes: number, work: (item: T) => Promise<void>): Promise<void> => {
  const left = items.values();
  const lane = async () => {
    for (const item of left) await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(lanes, items.length) }, lane));
};

/** The first file of a job stands for it, whatever the plan is. A web page has none. */
const firstOf = ({ files }: Task): Source | undefined => files[0]?.[1];

/**
 * What earlier runs of the same command made: the jobs, and the paths of their results that are here. The job's record
 * proves it: the same bytes and options, and files of the right name and size. So a run that was stopped goes on,
 * without sending or paying anything again.
 */
const findEarlier = async (
  tasks: Task[],
  nameOf: (task: Task) => Promise<string>,
  { lanes, needsData }: { lanes: number; needsData: boolean },
  { client, signal }: Context,
): Promise<Map<Source | undefined, { job: Job; paths: string[] }>> => {
  const folders = new Map<string, Promise<string[]>>();
  /** False in a first run, which so asks nothing. */
  const mayBeHere = async ({ files, place: { file, folder, name } }: Task): Promise<boolean> => {
    if (file) return (await infoOf(file)) !== undefined;
    const inside = folders.get(folder) ?? readdir(folder).catch(() => []);
    folders.set(folder, inside);
    const own = pathsOf(files.map(([, one]) => one));
    // Only the beginning: the end of a very long name is cut off in the result. Other names come from the API.
    const start = name ? keyOf(stemOf(name.input)).slice(0, 50) : "";
    return (await inside).some((one) => keyOf(one).startsWith(start) && !own.has(keyOf(join(folder, one))));
  };
  const newestJob = async (reference: string): Promise<Job | undefined> => {
    try {
      for await (const job of client.jobs.list({ reference, status: "succeeded", limit: 1 }, { signal }))
        return job as Job;
    } catch (error) {
      if (!(error instanceof PermissionDeniedError)) throw error;
    }
    return undefined;
  };
  const found = new Map<Source | undefined, { job: Job; paths: string[] }>();
  await inLanes(tasks, lanes, async (task) => {
    if (signal.aborted || !(await mayBeHere(task))) return;
    // A file that cannot be read is told about with the others, when its turn comes.
    const reference = await nameOf(task).catch(() => undefined);
    const job = reference === undefined ? undefined : await newestJob(reference);
    if (!job) return;
    const { paths } = await resultsHere(client, job, task, placesOf(task).flat(), signal);
    // The list of jobs leaves out what the tool found.
    const isShown = paths.length > 0 && needsData;
    const whole = isShown ? await client.jobs.get(job.id, {}, { signal }).catch(() => job) : job;
    found.set(firstOf(task), { job: whole as Job, paths });
  });
  return found;
};

/** The files of a job are deleted after a day, and the same work needs a new job then. */
const isGone = (job: Job): boolean => job.outputs.some(({ status }) => status === "deleted");

export const runTool = async (name: string, texts: string[], flags: RunFlags, context: Context): Promise<number> => {
  const { client, io, signal } = context;
  const tell = (text: string) => say(io, text);
  if (flags.options === "-" && texts.includes("-"))
    throw new UsageError(
      "Only one thing can come through the pipe: a file or the options. Give the other one by its path or with --option.",
    );
  const fields = await fieldsOf(flags, context.env, io.stdin);
  const tool = await toolOf(client, name, fields, signal);
  // `jpeg` is the same work as `jpg`: asked with a format, the API gives the one name that it has.
  const formats = (tool.input_schema as Schema).properties?.to?.enum;
  if (fields.to && formats?.length === 1) fields.to = formats[0];
  const plan = await planTasks(tool, fields, texts, flags, context, tell);
  const looksBack = tool.returns_files && !fields.reference && flags.out !== "-";
  if (texts.includes("-")) plan.checkFirst(looksBack);
  await context.pipe.read(tool.max_file_size, signal);
  const nameOf = (task: Task): Promise<string> => nameOfWork(context.apiKey, tool.name, fields, task);

  // What an earlier run made is no new work, needs no other name, and does not count.
  const found = looksBack
    ? await findEarlier(
        plan.tasksOf(plan.sources),
        nameOf,
        { lanes: flags.concurrency, needsData: flags.json === true },
        context,
      )
    : new Map<Source | undefined, { job: Job; paths: string[] }>();
  const isHere = new Set([...found.values()].flatMap(({ paths }) => paths.map(keyOf)));
  const own = plan.sources.filter(({ path }) => !path || !isHere.has(keyOf(path)));
  const left = plan.left + plan.sources.length - own.length;
  if (left > 0) tell(`${plural(left, "file")} left out: an earlier run made ${left === 1 ? "it" : "them"}.`);
  plan.check(own);

  // The surest places of all first, so that nobody takes the result of another file for its own.
  const stays = new Map<Source | undefined, string[]>();
  const claimed = new Set<string>();
  const before = flags.wait && !flags.again ? plan.tasksOf(own) : [];
  for (const at of [0, 1, 2]) {
    for (const task of before) {
      const job = found.get(firstOf(task))?.job;
      const places = placesOf(task)[at];
      // Asked to replace it, the same job gives its files once more. When they are gone that would cost again. A link is
      // read anew in any case, because nobody can know whether it has changed.
      if (!job || !places || stays.has(firstOf(task))) continue;
      if (flags.overwrite && !(isGone(job) && task.isFixed)) continue;
      const { whole } = await resultsHere(client, job, task, places, signal, claimed);
      if (!whole) continue;
      stays.set(firstOf(task), whole);
      for (const path of whole) claimed.add(keyOf(path));
    }
  }
  const tasks = plan.tasksOf(own, stays);

  const results = new Map<Task, Result>();
  const resultOf = (task: Task): Result => {
    const known = results.get(task);
    if (known) return known;
    const result = blankResult(task.files.map(([, one]) => one.shown));
    results.set(task, result);
    return result;
  };
  const note = (task: Task, { id, status, data, credits, warnings }: Job) =>
    Object.assign(resultOf(task), { job_id: id, status, data, credits, warnings });
  // Paths say what they are. Facts of several files do not, so those come as the list that `--json` prints.
  const isList = flags.json === true || (flags.wait && !tool.returns_files && tasks.length > 1);
  const give = (task: Task, paths: string[]) => {
    resultOf(task).outputs = paths;
    if (!isList) for (const path of paths) printPath(io, path);
  };

  const open: Task[] = [];
  for (const task of tasks) {
    const job = found.get(firstOf(task))?.job;
    const paths = stays.get(firstOf(task));
    if (job && paths) {
      note(task, job);
      give(task, paths);
    } else open.push(task);
  }
  if (tool.returns_files && flags.wait) {
    const folders = open.flatMap(({ place }) =>
      place.pipe ? [] : [place.file === undefined ? place.folder : dirname(place.file)],
    );
    for (const folder of new Set(folders)) await checkFolder(folder);
  }

  const kept = tasks.length - open.length;
  let done = kept;
  let unsent = 0;
  let isHopeless = false;
  /** One exit code for each file that did not work out. */
  const ends: number[] = [];
  const work = async (task: Task): Promise<void> => {
    if (signal.aborted) return;
    const { inputs } = resultOf(task);
    if (isHopeless) {
      unsent++;
      const message = "Not sent, because another file failed for a reason that holds for all.";
      resultOf(task).error = { message, code: null, param: null, request_id: null };
      return;
    }
    const about =
      inputs.length === 0 ? "" : `${inputs.length > 2 ? plural(inputs.length, "file") : inputs.join(", ")}: `;
    let job: Job | undefined;
    let reference: string | undefined;
    const update = (one: Job) => {
      job = one;
      note(task, one);
    };
    try {
      if (flags.wait) {
        let goals = task.expected === undefined ? [] : [task.expected];
        // Done anew, the same work gives the same files, and only the API can tell how some of them end.
        const earlier = found.get(firstOf(task))?.job;
        if (earlier && (!task.isFixed || isGone(earlier))) goals = await goalsOf(client, earlier, task.place, signal);
        for (const goal of goals) await checkFree(goal, flags.overwrite === true);
      }
      const many = new Set(tool.file_fields.filter((one) => one.max_files > 1).map((one) => one.name));
      reference = await nameOf(task);
      const input: Fields = { reference, ...fields };
      for (const [field, { value }] of task.files)
        input[field] = many.has(field) ? [...((input[field] as unknown[]) ?? []), value] : value;
      // What stands behind a link can have changed since the last run, so each run reads it anew.
      const options = { idempotencyKey: task.isFixed ? reference : `cli-${randomUUID()}`, signal };
      if (!flags.wait) {
        const started = await client.start(tool.name, input, options);
        update(started);
        if (!isList) io.stdout(`${started.id}\n`);
        done++;
        return;
      }
      const maxWait = flags.maxWait === undefined ? {} : { maxWait: flags.maxWait * 1000 };
      const ended = await client.run(tool.name, input, { ...options, ...maxWait, onUpdate: update });
      for (const one of ended.warnings) tell(`${about}${one.message}`);
      if (!hasEnded(ended)) throw new NotReadyError(flags.maxWait);
      if (task.place.pipe && (await pipeJob(client, ended, io, signal, tell))) {
        done++;
        return;
      }
      const isKnown = !flags.overwrite && found.get(firstOf(task))?.job.id === ended.id;
      const paths = await saveJob(client, ended, task.place, signal, { claimed, isKnown });
      give(task, paths);
      if (paths.length === 0 && !isList) io.stdout(`${JSON.stringify(ended.data, null, 2)}\n`);
      done++;
    } catch (error) {
      if (signal.aborted) {
        // The next run goes on with the job of a local file. Any other job is told about, or nobody would fetch it.
        if (task.isFixed || !reference) return;
        const own = fields.reference ? "" : ` --reference ${reference}`;
        if (job) tell(`${about}goes on as ${job.id}. Get it with: novitora jobs wait ${job.id}`);
        else tell(`${about}its job may go on. Look for it with: novitora jobs list${own}`);
        return;
      }
      const told = describe(error);
      if (told.code === "job_canceled" || told.code === "already_deleted")
        told.message += " To run it anew, pass --again.";
      else if (job && !(error instanceof JobFailedError))
        told.message += `${hasEnded(job) ? " The job is done and paid." : ""} Get the result with: novitora jobs wait ${job.id} --out <path>`;
      resultOf(task).error = told;
      // The place that is taken can be that of the file itself.
      sayError(io, told.message.startsWith(`${inputs[0]} `) ? "" : about, told);
      ends.push(exitOf(error));
      isHopeless ||= isForAll(error);
    }
  };
  await inLanes(open, flags.concurrency, work);

  if (isList) io.stdout(`${JSON.stringify(tasks.map(resultOf), null, 2)}\n`);
  if (kept > 0) {
    const [were, them] = kept === 1 ? ["was", "it"] : ["were", "them"];
    tell(
      `${plural(kept, "result")} ${were} here already, so nothing was sent for ${them}. --again --overwrite makes ${them} anew.`,
    );
  }
  const progress = `${done} of ${plural(tasks.length, "file")} ${flags.wait ? "done" : "started"}`;
  if (signal.aborted) {
    const isSafe = tasks.every((task) => task.isFixed);
    const next = flags.again
      ? "With --again the same command begins anew, and costs again"
      : `The same command goes on from here, ${isSafe ? "and nothing is paid twice" : "but it reads links anew, and that costs again"}`;
    tell(`stopped, ${progress}. ${next}.`);
    return EXIT_STOPPED;
  }
  const waiting = ends.filter((one) => one === EXIT_NOT_READY).length;
  const failed = ends.length - waiting;
  const parts = [
    progress,
    ...(failed > 0 ? [`${failed} failed`] : []),
    ...(waiting > 0 ? [`${waiting} not ready yet`] : []),
    ...(unsent > 0 ? [`${unsent} not sent, because the answer would be the same`] : []),
  ];
  if (tasks.length > 1 && parts.length > 1) tell(`${parts.join(", ")}.`);
  return [EXIT_REFUSED, EXIT_FAILED, EXIT_NOT_READY].find((one) => ends.includes(one)) ?? EXIT_OK;
};

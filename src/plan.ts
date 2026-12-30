// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { basename, dirname, extname, join } from "node:path";
import { APIError, type components, NotFoundError, type Novitora } from "@novitora/sdk/node";
import { Exclusion } from "./exclude.js";
import { expandInputs, keyOf, pipedIn, quotable, type Source, sourceOf, UsageError } from "./inputs.js";
import type { PipedFile } from "./pipe.js";
import { bodyOf, endOf, freeEnd, type Name, outOf, type Place, pathFor, stemOf } from "./results.js";

export type Tool = components["schemas"]["Tool"];
export type Fields = Record<string, unknown>;

/** What the command line says about a run. */
export interface RunFlags {
  to?: string;
  from?: string;
  option?: string[];
  optionEnv?: string[];
  options?: string;
  file?: string[];
  out?: string;
  each?: boolean;
  together?: boolean;
  overwrite?: boolean;
  again?: boolean;
  json?: boolean;
  wait: boolean;
  maxWait?: number;
  concurrency: number;
  exclude?: string[];
  dryRun?: boolean;
  maxCredits?: number;
  record?: string;
  watch?: boolean;
}

/** One job to run. */
export interface Task {
  files: [field: string, source: Source][];
  place: Place;
  /** The result, when its name is known before the job ran. */
  expected: string | undefined;
  /** False when the next run starts a new job: a link or a web page can have changed, and `--again` asks for one. */
  isFixed: boolean;
  /** It is made of a link or a web page, or nobody can tell. */
  hasLink: boolean;
}

/** `a=1` as a pair. Only the first `=` parts them, so a value may hold more. */
const pairOf = (text: string, flag: string, example: string): [string, string] => {
  const at = text.indexOf("=");
  if (at < 1) throw new UsageError(`${flag} needs a name and a value, such as ${flag} ${example}.`);
  return [text.slice(0, at).trim(), text.slice(at + 1)];
};

/** The tool's options. They go as text, and the API reads numbers, true or false, and lists out of it. */
export const fieldsOf = async (
  flags: RunFlags,
  env: Record<string, string | undefined>,
  stdin: () => Promise<string>,
): Promise<Fields> => {
  const fields: Fields = {};
  if (flags.options !== undefined) {
    let given: unknown;
    try {
      given = JSON.parse(flags.options === "-" ? await stdin() : flags.options);
    } catch {
      // Without the text: it may hold a password.
      throw new UsageError("--options is not JSON.");
    }
    if (typeof given !== "object" || given === null || Array.isArray(given)) {
      throw new UsageError('--options has to be a JSON object, such as {"to":"pdf"}.');
    }
    Object.assign(fields, given);
  }
  for (const text of flags.option ?? []) {
    const [name, value] = pairOf(text, "--option", "every=6");
    fields[name] = value;
  }
  for (const text of flags.optionEnv ?? []) {
    const [name, variable] = pairOf(text, "--option-env", "password=PDF_PASSWORD");
    const value = env[variable];
    if (!value) throw new UsageError(`The environment variable ${variable} is empty or not set.`);
    fields[name] = value;
  }
  const format = (text: string) => text.toLowerCase().replace(/^\./, "");
  if (flags.to !== undefined) fields.to = format(flags.to);
  if (flags.from !== undefined) fields.from_format = format(flags.from);
  return fields;
};

/** What the API says about one option. */
export interface Field {
  type?: string | string[];
  description?: string;
  default?: unknown;
  enum?: string[];
  "x-extensible-enum"?: string[];
}
export interface Schema {
  properties?: Record<string, Field>;
  required?: string[];
  additionalProperties?: unknown;
}

/**
 * The API's own description of a tool, so newer tools work too. With formats, `convert` says what fits these: an
 * impossible one is found here, before a big file is sent.
 */
export const toolOf = async (client: Novitora, name: string, fields: Fields, signal: AbortSignal): Promise<Tool> => {
  const formats: { to?: string; from_format?: string } = {};
  if (name === "convert" && fields.to) formats.to = String(fields.to);
  if (name === "convert" && fields.from_format) formats.from_format = String(fields.from_format);
  try {
    return await client.tools.get(name, formats, { signal });
  } catch (error) {
    if (error instanceof NotFoundError)
      throw new UsageError(`There is no tool \`${name}\`. \`novitora tools\` lists them.`);
    if (error instanceof APIError && error.status === 422)
      throw new UsageError(`${error.message} \`novitora formats\` lists what can become what.`);
    throw error;
  }
};

const isFile = (tool: Tool, name: string): boolean => tool.file_fields.some((one) => one.name === name);
const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === "";

/** Finds a slip before anything is sent. */
const checkFields = (tool: Tool, fields: Fields, files: ReadonlySet<string>): void => {
  const schemas = [tool.input_schema, tool.settings_schema] as Schema[];
  const known = new Set(schemas.flatMap((one) => Object.keys(one.properties ?? {})));
  const see = `\`novitora tools ${tool.name}\` shows what it takes.`;
  for (const name of Object.keys(fields)) {
    if (isFile(tool, name)) throw new UsageError(`\`${name}\` is a file, not an option. ${see}`);
    if (!known.has(name) && schemas.every((one) => one.additionalProperties === false))
      throw new UsageError(
        `${tool.name} has no option \`${name}\`${tool.name === "convert" && fields.to ? ` when it makes ${fields.to}` : ""}. ${see}`,
      );
  }
  const isGiven = (name: string) => files.has(name) || !isEmpty(fields[name]);
  for (const name of schemas.flatMap((one) => one.required ?? []).filter((one) => !isGiven(one))) {
    if (name === "to") throw new UsageError("Say with --to what to make, such as --to pdf.");
    throw new UsageError(
      `${tool.name} also needs ${isFile(tool, name) ? `--file ${name}=<path>` : `--option ${name}=…`}.`,
    );
  }
  if (tool.needs_one_of.length > 0 && !tool.needs_one_of.some(isGiven))
    throw new UsageError(`${tool.name} needs at least one of these options: ${tool.needs_one_of.join(", ")}.`);
};

/** What a command stands for. */
export interface Plan {
  out: { file?: string; folder?: string; pipe?: boolean };
  /**
   * Looks for the files. `left`: how many were found beside them that only an earlier run can have made. With `--watch`
   * it looks again and again, and finding none is no mistake.
   */
  look: () => Promise<{ sources: Source[]; left: number }>;
  /**
   * The jobs for these files, or for some of them. Those that have their results already need no names: `kept`. A path
   * that ends in `.*` there is one whose ending nobody knows yet.
   */
  tasksOf: (sources: Source[], kept?: Map<Source | undefined, string[]>) => Task[];
  /** Refuses what does not fit: too many files or too few, and results that have no place of their own. */
  check: (sources: Source[]) => void;
  /** The same before a pipe is read, which can take long, and so before anybody knows what an earlier run has made. */
  checkFirst: (sources: Source[], looksBack: boolean) => void;
  /** The command names files, and none of them is there. */
  lacksFiles: (sources: Source[]) => boolean;
}

/** A path without its ending. */
const bare = (path: string): string => join(dirname(path), stemOf(path));

/** Where a result goes, as far as that is known before: `*` stands for what only the API can tell. */
export const shapeOf = ({ expected, files, place }: Task): string => {
  const path = place.each ? files[0]?.[1].path : undefined;
  const body = place.name ? bodyOf(place.name, "*") : path ? `${stemOf(path)}*` : "*";
  return expected ?? place.file ?? join(place.folder, `${body}.*`);
};

/** Everything that can be known and refused before a byte is sent: which jobs, from what, and where they go. */
export const planTasks = async (
  tool: Tool,
  fields: Fields,
  texts: string[],
  flags: RunFlags,
  {
    client,
    cwd,
    signal,
    pipe,
    nothingFound,
  }: {
    client: Novitora;
    cwd: string;
    signal: AbortSignal;
    pipe: PipedFile;
    nothingFound?: ((text: string) => void) | undefined;
  },
  warn: (text: string) => void,
  skip: ReadonlySet<string> = new Set(),
): Promise<Plan> => {
  // The main field stands first. `convert` has one for a single file, and one for several in one job.
  const first = flags.together ? tool.file_fields.find((one) => one.max_files > 1) : tool.file_fields[0];
  if (flags.together && !first)
    throw new UsageError(`${tool.name} takes one file for each job, so --together does not fit.`);
  if (!first && texts.length > 0) throw new UsageError(`${tool.name} takes no files.`);
  // `make-speech` takes a file or a `text`, so there an option can stand in the place of the files.
  const isOneOf = first !== undefined && tool.needs_one_of.includes(first.name);
  const others = isOneOf ? tool.needs_one_of.filter((name) => !isFile(tool, name)) : [];
  const instead = others.map((name) => fields[name]).filter((value) => !isEmpty(value));
  const isText = instead.length > 0 && !instead.some((value) => /^\s*https?:\/\/\S+\s*$/i.test(String(value)));
  if (first && texts.length === 0 && instead.length === 0 && (isOneOf || first.min_files > 0)) {
    const or = others.map((name) => ` Or give --option ${name}=….`).join("");
    throw new UsageError(`Say which files: paths, patterns, a folder or https:// links.${or}`);
  }
  const main = texts.length > 0 ? first : undefined;
  const isTogether = main !== undefined && main.max_files > 1;

  const beside: [string, Source][] = [];
  const exclusion = new Exclusion(flags.exclude ?? [], cwd);
  for (const text of flags.file ?? []) {
    const [field, value] = pairOf(text, "--file", "subtitles=film.srt");
    if ([main?.name, "file", "files"].includes(field))
      throw new UsageError(`The files for \`${field}\` stand after the name of the tool, without --file.`);
    const most = tool.file_fields.find((one) => one.name === field)?.max_files;
    if (!most) throw new UsageError(`${tool.name} takes no file as \`${field}\`.`);
    if (beside.filter(([name]) => name === field).length === most)
      throw new UsageError(`${tool.name} takes only ${most === 1 ? "one file" : `${most} files`} as \`${field}\`.`);
    if (value === "-")
      throw new UsageError("Only the file of the tool itself can come through the pipe, not one of --file.");
    const source = await sourceOf(value, cwd);
    if (!source) throw new UsageError(`No file at ${quotable(value)}.`);
    if (source.path && exclusion.holds(source.path))
      throw new UsageError(`--exclude leaves out ${quotable(value)}, but --file ${field} needs it.`);
    beside.push([field, source]);
  }
  // The name of what comes through the pipe says what it is, so a tool without this option needs none.
  const format = fields.from_format;
  const isPiped = main !== undefined && texts.includes("-");
  if (isPiped && !(tool.input_schema as Schema).properties?.from_format) delete fields.from_format;
  checkFields(tool, fields, new Set([...(main ? [main.name] : []), ...beside.map(([field]) => field)]));

  const out = await outOf(flags, cwd);
  const savesFiles = flags.wait && tool.returns_files;
  if (out.pipe && flags.json)
    throw new UsageError("--json and --out - both write to the standard output. Take one of them.");
  if (out.pipe && !flags.wait)
    throw new UsageError(
      "--no-wait only starts the job, so there is no result for the pipe. Leave --no-wait or --out - out.",
    );
  if (!savesFiles && !out.pipe && (flags.out !== undefined || flags.each))
    warn(`${flags.wait ? `${tool.name} makes no files` : "--no-wait only starts the jobs"}, so nothing is saved.`);
  const needsOut = savesFiles && flags.out === undefined;
  if (isTogether && needsOut)
    throw new UsageError("Say with --out what the one result becomes, such as --out all.pdf.");

  const isConvert = tool.name === "convert" && !isTogether;
  /** The endings that fit. The API is asked about unknown ones: it has second names for formats, such as `jpeg`. */
  const formats = new Set<string>(isConvert ? [] : main?.accepts);
  const fitting = new Set<string>();
  const asked = new Set<string>();
  const fits = async (endings: string[]): Promise<Set<string>> => {
    if (isConvert && formats.size === 0)
      for await (const one of client.formats.list({ to: String(fields.to) }, { signal })) formats.add(one.name);
    for (const ending of endings.filter((one) => !asked.has(one))) {
      const names = formats.has(ending) || ending === "" ? [ending] : [];
      if (names.length === 0)
        for await (const one of client.formats.list({ from_format: ending }, { signal })) names.push(one.name);
      if (ending === "" ? fields.from_format !== undefined : names.some((one) => formats.has(one))) fitting.add(ending);
      asked.add(ending);
    }
    return fitting;
  };
  const find = (): Promise<Source[]> =>
    expandInputs(texts, cwd, {
      out,
      needsOut,
      fits,
      wanted: isConvert ? `that can become ${fields.to}` : `that ${tool.name} takes`,
      warn,
      piped: () => pipedIn(pipe, format),
      exclude: flags.exclude ?? [],
      skip,
      mayBeEmpty: flags.watch === true,
      nothingFound,
    });

  const folderOf = ({ path, below }: Source): string =>
    out.folder ? join(out.folder, isTogether ? "" : below) : path === undefined ? cwd : dirname(path);
  /** How a result can end, when that is known before. Several files come as a ZIP. */
  const endings = fields.to ? [`.${fields.to}`, ".zip"] : undefined;

  // A pattern can find what an earlier run made too. `a-compress-image.jpg` beside `a.jpg` is known by its name, which
  // only we give, so also when `a.jpg` has changed since. Where this run would not call a result so, because it goes
  // elsewhere or ends in another way, that is a file like any other.
  const look = async (): Promise<{ sources: Source[]; left: number }> => {
    const found = main ? await find() : [];
    const made = new Set<string>();
    for (const one of tool.returns_files && !out.file && !out.pipe ? found : []) {
      if (!one.path || keyOf(dirname(one.path)) !== keyOf(folderOf(one))) continue;
      for (const keepsEnding of [true, false]) {
        const name = { input: basename(one.path), keepsEnding, more: endOf(tool.name, 1) };
        made.add(keyOf(join(folderOf(one), bodyOf(name, "*"))));
      }
    }
    const isMade = ({ path = "" }: Source): boolean =>
      [bare(path), bare(path).replace(/-\d+$/, "")].some((one) => made.has(keyOf(one))) &&
      (!endings || endings.some((one) => keyOf(one) === keyOf(extname(path))));
    const sources = found.filter((one) => !isMade(one));
    return { sources, left: found.length - sources.length };
  };

  /** The jobs for these files. No two results get one name, and none gets that of a file which this run reads. */
  const tasksOf = (sources: Source[], kept = new Map<Source | undefined, string[]>()): Task[] => {
    // What is given away: a path without its ending, and the endings. `*` is one that nobody knows before. A result
    // says whose it is; a file that is read, or a result that stays, is in the way of every other one.
    const taken = new Map<string, [ending: string, whose?: Source][]>();
    const take = (path: string, ending: string, whose?: Source) =>
      taken.set(keyOf(path), [...(taken.get(keyOf(path)) ?? []), [keyOf(ending), whose]]);
    const isTaken = (path: string, ending: string, by?: Source): boolean =>
      (taken.get(keyOf(path)) ?? []).some(
        ([other, whose]) =>
          (whose === undefined || whose !== by) && (other === "*" || ending === "*" || other === keyOf(ending)),
      );
    for (const { path } of [...sources, ...beside.map(([, one]) => one)]) if (path) take(bare(path), extname(path));
    for (const path of [...kept.values()].flat()) take(bare(path), extname(path) === ".*" ? "*" : extname(path));

    // Only the API knows the name for a link or an id, for one result of several files, and when `file_name` gives one.
    const isOurs = !isTogether && !fields.file_name;
    // Sorted, so that the names do not depend on the order in which the files are given.
    const local = sources
      .flatMap((one) => (isOurs && one.name ? [{ one, input: one.name, key: keyOf(one.path ?? one.name) }] : []))
      .sort((a, b) => (a.key < b.key ? -1 : 1));
    const stems = new Map<string, number>();
    for (const { one, input } of local) {
      const key = keyOf(join(folderOf(one), stemOf(input)));
      stems.set(key, (stems.get(key) ?? 0) + 1);
    }
    const names = new Map<Source, Name>();
    for (const { one, input } of local) {
      const stem = join(folderOf(one), stemOf(input));
      if (flags.each) {
        // The API gives the names. They begin like that of the file, so the results of others keep clear of it.
        take(stem, "*", one);
        continue;
      }
      if (kept.has(one)) continue;
      const keepsEnding = (stems.get(keyOf(stem)) ?? 0) > 1;
      const placesOf = (more: string) =>
        (endings ?? [extname(input), "*"]).map((ending) => {
          const path = join(folderOf(one), bodyOf({ input, keepsEnding, more }, ending));
          return { path, ending };
        });
      const more = freeEnd(tool.name, (end) => !placesOf(end).some(({ path, ending }) => isTaken(path, ending)));
      for (const { path, ending } of placesOf(more)) take(path, ending, one);
      names.set(one, { input, keepsEnding, more });
    }

    const taskOf = (files: Source[]): Task => {
      const [first] = files;
      const own = [...files, ...beside.map(([, one]) => one)];
      const name = first && names.get(first);
      const place: Place = {
        tool: tool.name,
        ...(out.file ? { file: out.file } : {}),
        folder: first ? folderOf(first) : (out.folder ?? cwd),
        name,
        isTaken: (path) => isTaken(bare(path), extname(path), first),
        each: flags.each === true,
        overwrite: flags.overwrite === true,
        ...(out.pipe ? { pipe: true } : {}),
      };
      const hasLink = own.length > 0 ? !own.every((one) => one.fixed) : !isText;
      const isKnown = savesFiles && !out.pipe && (out.file || (name && fields.to));
      return {
        files: [...files.map((one): [string, Source] => [main?.name as string, one]), ...beside],
        place,
        expected: isKnown ? pathFor(place, `x.${fields.to}`) : undefined,
        isFixed: !flags.again && !hasLink,
        hasLink,
      };
    };
    return !main || isTogether ? [taskOf(sources)] : sources.map((one) => taskOf([one]));
  };

  /** `certain` are the ones that no earlier run can have made, so that the others do not count yet. */
  const check = (sources: Source[], certain = sources): void => {
    if (main && isTogether) {
      // A job gives all its files, so one of them can be enough.
      const least = sources.some(({ value }) => /^job_/.test(String(value))) ? 1 : main.min_files;
      if (sources.length < least || sources.length > main.max_files)
        throw new UsageError(`${tool.name} takes ${main.min_files} to ${main.max_files} files, not ${sources.length}.`);
      return;
    }
    if (certain.length > 1) {
      if (out.pipe)
        throw new UsageError(`--out - takes one result, but there are ${sources.length}. Give --out a folder instead.`);
      if (out.file)
        throw new UsageError(
          `--out ${flags.out} is one file, but there are ${sources.length} results. End it with / for a folder.`,
        );
      if (flags.each && needsOut)
        throw new UsageError("With --each and several files, say with --out where the results go.");
      if (fields.file_name) throw new UsageError(`\`file_name\` names one result, but there are ${sources.length}.`);
    }
    // Two files of one name could only be told apart by a number, and nobody would know which is which.
    const seen = new Map<string, Source>();
    for (const one of savesFiles && !out.pipe ? certain : []) {
      if (!one.name) continue;
      // With --each the API chooses the names, and it knows nothing of the other files.
      const key = keyOf(join(folderOf(one), flags.each ? stemOf(one.name) : one.name));
      const other = seen.get(key);
      if (other)
        throw new UsageError(
          `The results of ${other.shown} and ${one.shown} would have the same names in ${folderOf(one)}. Give each its own --out, or the folder they are in: it keeps its subfolders.`,
        );
      seen.set(key, one);
    }
  };
  const checkFirst = (sources: Source[], looksBack: boolean): void => {
    const places = new Set(sources.map((one) => keyOf(out.file ?? folderOf(one))));
    const isCertain = ({ path }: Source) =>
      !path ||
      !places.has(keyOf(out.file ? path : dirname(path))) ||
      endings?.every((one) => keyOf(one) !== keyOf(extname(path)));
    check(sources, looksBack ? sources.filter(isCertain) : sources);
  };
  const lacksFiles = (sources: Source[]): boolean => main !== undefined && sources.length === 0;
  return { out, look, tasksOf, check, checkFirst, lacksFiles };
};

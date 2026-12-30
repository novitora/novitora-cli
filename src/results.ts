// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createReadStream } from "node:fs";
import { access, constants } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { type Download, type FileObject, type Job, type Novitora, NovitoraError, save } from "@novitora/sdk/node";
import { infoOf, keyOf, oneLine, pathsOf, plain as plainText, UsageError } from "./inputs.js";
import { type Ends, sendOn } from "./pipe.js";
import type { Task } from "./plan.js";
import { sizesInZip } from "./zip.js";

/** The name that we give a result: that of its input, with its own ending. */
export interface Name {
  input: string;
  /** `a.png` and `a.jpg` cannot both become `a.webp`: there the old ending stays as well, as in `a.png.webp`. */
  keepsEnding: boolean;
  /** What stands behind it when the plain name is taken, such as `-compress-image`. */
  more: string;
}

/** Where the results of a job go. */
export interface Place {
  tool: string;
  /** The exact file, when the user named one. */
  file?: string;
  folder: string;
  /** Undefined when the API names the result. */
  name: Name | undefined;
  /** True where this run reads a file, and where another result of it goes. A result never goes there by itself. */
  isTaken: (path: string) => boolean;
  /** Every file on its own, not one ZIP. */
  each: boolean;
  overwrite: boolean;
  /** It is written to the standard output, and nothing is saved. */
  pipe?: boolean;
}

export const stemOf = (name: string): string => basename(name, extname(name));

/** What `--out` means: a folder when it ends with `/`, is one already, or has no ending as `x.pdf` has. `-` is the pipe. */
export const outOf = async (
  { out, each }: { out?: string; each?: boolean },
  cwd: string,
): Promise<{ file?: string; folder?: string; pipe?: boolean }> => {
  if (out === undefined) return {};
  if (out.trim() === "") throw new UsageError("--out is empty. Is a variable not set?");
  if (out === "-") {
    if (each) throw new UsageError("--each can make several files, and the pipe takes one. Give --out a folder.");
    return { pipe: true };
  }
  const path = resolve(cwd, out);
  const there = await infoOf(path);
  const isFolder = /[\\/]$/.test(out) || (there ? there.isDirectory() : extname(path) === "");
  if (!isFolder && each)
    throw new UsageError("--each can make several files, so --out has to be a folder. End it with /.");
  return isFolder ? { folder: path } : { file: path };
};

/** Finds out before anything is sent whether results can be saved in a folder, which may not be there yet. */
export const checkFolder = async (folder: string): Promise<void> => {
  let there = folder;
  while (!(await infoOf(there)) && dirname(there) !== there) there = dirname(there);
  if (!(await infoOf(there))?.isDirectory()) throw new UsageError(`${there} is not a folder, so nothing can go there.`);
  await access(there, constants.W_OK).catch(() => {
    throw new UsageError(`No file can be saved in ${there}: it is not writable. Say with --out where the results go.`);
  });
};

/** Joined, and the stem cut so that a file system takes the name. */
const joined = (stem: string, more: string, bytes: number): string => {
  const letters = [...stem.slice(0, bytes)]; // a letter takes a byte at least
  while (letters.length > 1 && Buffer.byteLength(letters.join("") + more) > bytes) letters.pop();
  return letters.join("") + more;
};

/** Our name for a result, before its ending. A file system takes 255 bytes, and the longest ending is `.numbers`. */
export const bodyOf = ({ input, keepsEnding, more }: Name, ending: string): string =>
  joined(keepsEnding && keyOf(extname(input)) !== keyOf(ending) ? input : stemOf(input), more, 240);

/** What makes a name free: nothing, else the name of the tool, else that and a number. */
export const endOf = (tool: string, count: number): string => {
  // The API gives the name of the tool too, and that is no path either.
  const name = tool.replace(/[^\w-]+/g, "-").slice(0, 60);
  return count === 0 ? "" : `-${name}${count === 1 ? "" : `-${count}`}`;
};

export const freeEnd = (tool: string, isFree: (end: string) => boolean): string => {
  for (let count = 0; ; count++) if (isFree(endOf(tool, count))) return endOf(tool, count);
};

/** The place of a result that the API calls `name`. That is only ever a name for us, never a path. */
export const pathFor = ({ file, folder, name: own, tool, isTaken }: Place, name: string): string => {
  if (file) return file;
  const given = basename(oneLine(plainText(name)));
  const plain = ["", ".", ".."].includes(given) ? "result" : given;
  // The longest that a format has is `.numbers`. What is longer is a part of the name.
  const ending = Buffer.byteLength(extname(plain)) > 15 ? "" : extname(plain);
  const pathWith = (end: string): string => {
    // Without an ending of its own, a result of `a.png` that keeps the old one would pass for another file's `a` with one.
    const body =
      own && ending
        ? bodyOf({ ...own, more: own.more + end }, ending)
        : joined(plain.slice(0, plain.length - ending.length), end, 255 - Buffer.byteLength(ending));
    return join(folder, oneLine(body + ending));
  };
  return pathWith(freeEnd(tool, (end) => !isTaken(pathWith(end))));
};

/** What the job was asked for, without the extra files that have a label. */
const isMain = ({ label }: FileObject): boolean => label === null;
const mainOf = (job: Job): FileObject[] => job.outputs.filter(isMain);
const hasResult = (job: Job): boolean => mainOf(job).length > 0 || job.download_url !== null;

/** Every file of a job, also when the job itself lists only the first of them. */
const outputsOf = async (client: Novitora, job: Job, signal: AbortSignal): Promise<FileObject[]> => {
  if (job.output_count <= job.outputs.length) return job.outputs;
  const all: FileObject[] = [];
  for await (const file of client.jobs.outputs(job.id, {}, { signal })) all.push(file);
  return all;
};

/** A job can have a result and not show it in its own list. Nobody may hear "done" then, without a file. */
const withResult = async (client: Novitora, job: Job, signal: AbortSignal): Promise<Job> =>
  mainOf(job).length > 0 ? job : { ...job, outputs: await outputsOf(client, job, signal) };

/** The API names a ZIP by what it was asked for, or by the first file it read. */
const zipOf = ({ options, inputs }: Job): string => {
  const { file_name: wanted } = options;
  return `${typeof wanted === "string" ? wanted : stemOf(inputs[0]?.name ?? "result")}.zip`;
};

/** Several files come as a ZIP, and one that is called `cover.png` opens nowhere. */
const isMisnamed = (job: Job, { each, file }: Place): boolean =>
  !each && file !== undefined && mainOf(job).length > 1 && keyOf(extname(file)) !== ".zip";

/**
 * Where a result can be, the surest places first. A run with other files had other names to keep clear of, so it can
 * have chosen another one. With the old ending a name says whose result it is, unless the result ends in the same way:
 * then one with a number is surer, because it was chosen when somebody else had the plain one. Without the old ending it
 * can be that of a file beside it.
 */
export const placesOf = ({ files, place }: Task): Place[][] => {
  const own = pathsOf(files.map(([, one]) => one));
  const isTaken = (path: string) => own.has(keyOf(path));
  const { name, tool } = place;
  if (!name) return [[{ ...place, isTaken }], [place]];
  const named = (keepsEnding: boolean, counts: number[]) =>
    counts.map((count): Place => ({ ...place, name: { ...name, keepsEnding, more: endOf(tool, count) }, isTaken }));
  return [named(true, [2, 1, 0]), named(false, [0, 1, 2]), [place]];
};

/** What a place gets of a job: its files, or one ZIP. No record says how big a ZIP is, only what is in it. */
const wantedOf = (job: Job, outputs: FileObject[], { each }: Place) => {
  const files = outputs.filter((file) => each || isMain(file));
  const isZip = !each && files.length > 1;
  return { files, isZip, wanted: isZip ? [{ name: zipOf(job), size: null }] : files };
};

/** Where this run would save the results of an earlier job, and so those of the same work done anew. */
export const goalsOf = async (client: Novitora, job: Job, place: Place, signal: AbortSignal): Promise<string[]> =>
  wantedOf(job, await outputsOf(client, job, signal), place).wanted.map(({ name }) => pathFor(place, name));

/** The results of a job in these places: the paths of all that are there, and `whole` when none is missing. */
export const resultsHere = async (
  client: Novitora,
  job: Job,
  { place }: Task,
  places: Place[],
  signal: AbortSignal,
  claimed = new Set<string>(),
): Promise<{ paths: string[]; whole: string[] | undefined }> => {
  const outputs = await outputsOf(client, job, signal);
  const here: string[] = [];
  for (const one of places) {
    // A file of the user can have the same size by chance, but it is older than the job. Only where this run saves its
    // results the time does not count, because the clock of this machine can be wrong.
    const since = one === place ? 0 : Date.parse(job.created_at) - 60_000;
    if (isMisnamed(job, one)) continue;
    // A ZIP that another command made can have the same name.
    const { files, isZip, wanted } = wantedOf(job, outputs, one);
    const paths: string[] = [];
    for (const { name, size } of wanted) {
      const path = pathFor(one, name);
      // What this run reads is no result, nor is that of another file, also when the two have the same size.
      if (one.isTaken(path) || claimed.has(keyOf(path))) continue;
      if (isZip ? await holds(path, files, since) : await isThere(path, size, since)) paths.push(path);
    }
    here.push(...paths);
    if (paths.length > 0 && paths.length === wanted.length) return { paths: here, whole: paths };
  }
  return { paths: here, whole: undefined };
};

/** The size of a file that was written since then. */
const sizeOf = async (path: string, since: number): Promise<number | undefined> => {
  const info = await infoOf(path);
  return info?.isFile() && info.mtimeMs >= since ? info.size : undefined;
};

/** True for a ZIP with files of just these sizes. */
const holds = async (zip: string, files: FileObject[], since: number): Promise<boolean> => {
  const sizes = (await sizeOf(zip, since)) === undefined ? [] : await sizesInZip(zip).catch(() => []);
  return `${sizes.sort()}` === `${files.map(({ size }) => size).sort()}`;
};

const isThere = async (path: string, size: number | null, since = 0): Promise<boolean> =>
  (await sizeOf(path, since)) === size;

/** Nothing that is there is replaced unless somebody asked for it, and a folder or a device never. */
export const checkFree = async (path: string, overwrite: boolean): Promise<void> => {
  const there = await infoOf(path);
  if (there && !there.isFile())
    throw new NovitoraError(`${path} is ${there.isDirectory() ? "a folder" : "not a file"}, so nothing can go there.`);
  if (there && !overwrite)
    throw new NovitoraError(`${path} exists. Pass --overwrite to replace it, or --out to save elsewhere.`);
};

/** Writes what a job made into the pipe. False when it made no file. */
export const pipeJob = async (
  client: Novitora,
  ended: Job,
  ends: Ends,
  signal: AbortSignal,
  tell: (text: string) => void,
): Promise<boolean> => {
  const job = await withResult(client, ended, signal);
  if (!hasResult(job)) return false;
  if (mainOf(job).length > 1) tell("The result is several files, so a ZIP goes into the pipe.");
  await sendOn(await client.download(job, { signal }), ends, signal);
  return true;
};

/** Are these copies all that the record says the job has made? */
export const isWhole = async (
  files: { name: string; path: string }[],
  outputs: { path: string; size: number }[],
): Promise<boolean> => {
  const infos = await Promise.all(files.map(({ path }) => infoOf(path)));
  // The record can come from another system, with other signs between its folders.
  const nameOf = (path: string) => path.split(/[\\/]/).at(-1);
  const isKept = ({ path, size }: { path: string; size: number }) =>
    files.some(({ name }, at) => nameOf(path) === nameOf(name) && infos[at]?.isFile() && infos[at].size === size);
  return files.length === outputs.length && outputs.every(isKept);
};

/** Puts copies in their place of what a job of an earlier run made. Gives their paths. */
export const putBack = async (
  files: { name: string; path: string }[],
  place: Place,
  claimed: Set<string>,
): Promise<string[]> => {
  const goals = files.map(({ name, path }) => ({ name, from: path, to: pathFor(place, name) }));
  const keys = goals.map(({ to }) => keyOf(to));
  if (new Set(keys).size < keys.length || keys.some((key) => claimed.has(key)))
    throw new NovitoraError(`Two results of this run would be saved as one file in ${place.folder}.`);
  for (const key of keys) claimed.add(key);
  try {
    for (const { to } of goals) await checkFree(to, place.overwrite);
  } catch (error) {
    for (const key of keys) claimed.delete(key);
    throw error;
  }
  for (const { name, from, to } of goals) {
    const stream = Readable.toWeb(createReadStream(from)) as unknown as Download["stream"];
    await save({ name, stream, isZip: /\.zip$/i.test(name) } as Download, to);
  }
  return goals.map(({ to }) => to);
};

/**
 * Saves what a job made, and gives the paths. `claimed` has what this run wrote already, as `keyOf`. An earlier run can
 * have been stopped between two files of a job: of a job that `isKnown` from there, the ones that are here stay. So do
 * those that are `saved` when the same job is fetched again after a break.
 */
export const saveJob = async (
  client: Novitora,
  ended: Job,
  place: Place,
  signal: AbortSignal,
  { claimed = new Set<string>(), isKnown = false, saved = new Map<string, boolean>() } = {},
): Promise<string[]> => {
  const paths: string[] = [];
  // `saved` cannot tell: it also knows what an earlier try of this job wrote.
  const isOfThisJob = (path: string): boolean => paths.some((one) => keyOf(one) === keyOf(path));
  const keep = async (download: Download): Promise<string> => {
    const path = pathFor(place, download.name);
    try {
      if (isOfThisJob(path) || (claimed.has(keyOf(path)) && !saved.has(keyOf(path))))
        throw new NovitoraError(`Another result of this run is saved as ${path}.`);
      claimed.add(keyOf(path));
      saved.set(keyOf(path), false);
      await checkFree(path, place.overwrite);
    } catch (error) {
      await download.stream.cancel();
      throw error;
    }
    await save(download, path);
    saved.set(keyOf(path), true);
    return path;
  };
  const job = await withResult(client, ended, signal);
  if (isMisnamed(job, place))
    throw new NovitoraError("The result is several files. End --out with .zip, or with / and add --each.");
  if (!place.each) return hasResult(job) ? [await keep(await client.download(job, { signal }))] : [];
  for (const file of await outputsOf(client, job, signal)) {
    const path = pathFor(place, file.name);
    const isDone = saved.get(keyOf(path)) ?? (isKnown && !claimed.has(keyOf(path)));
    if (isDone && !isOfThisJob(path) && (await isThere(path, file.size))) {
      claimed.add(keyOf(path));
      paths.push(path);
    } else paths.push(await keep(await client.download(file, { signal })));
  }
  return paths;
};

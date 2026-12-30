// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { type FileInput, fromPath } from "@novitora/sdk/node";
import { glob, isDynamicPattern } from "tinyglobby";
import { Exclusion, withPlainParentheses } from "./exclude.js";
import type { PipedFile } from "./pipe.js";
import { plural } from "./words.js";

/** The command line itself is wrong: exit code 2, and nothing was sent. */
export class UsageError extends Error {}

/** A name can hold characters that a terminal, or GitHub's log, takes for a command. */
export const oneLine = (text: string): string => text.replace(/\p{Cc}/gu, " ");

/** The same, and what turns the direction of reading. In a path of the user's own such a letter can be right. */
const UNSEEN = /[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;

/** A text of the API for the standard output. It may have several lines. */
export const plain = (text: unknown): string => String(text).replace(UNSEEN, (one) => (one === "\n" ? one : " "));

/** JSON for the standard output. What a terminal could take for a command is written as `\u009b`, which means the same. */
export const jsonOf = (value: unknown): string =>
  (JSON.stringify(value, null, 2) ?? "null").replace(UNSEEN, (one) =>
    one === "\n" ? one : `\\u${one.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/**
 * A text from the command line, for a message. It can be a link that lacks its `https://`, and a link can have a secret
 * behind its `?`, or before its `@`. Of what looks like one, only the machine and the path are shown.
 */
export const quotable = (text: string): string => {
  const isLink =
    /^(https?:)?\/*[^/]*\.\w+(:\d+)?\//i.test(text) || /[?#].*=/s.test(text) || /^(?![a-z]:[\\/]).*:.*@/is.test(text);
  if (!isLink) return text;
  const [, start, place, rest] = text.match(
    /^((?:https?:)?\/*)(?:[^/?#]*@)?([^/?#@:]*(?::\d+)?(?:\/[^?#]*)?)(.*)$/is,
  ) as string[];
  return `${start}${place?.replace(/[^/]*:[^/]*@/g, "")}${rest && "…"}`;
};

/**
 * On macOS and Windows `IMG.JPG` and `IMG.jpg` are one file, and on macOS `é` is one letter however it is written.
 * Treated so everywhere, a command gives the same names on every machine.
 */
export const keyOf = (path: string): string => oneLine(path.normalize().toLowerCase());

/** One thing to work on: a file of this machine, a link, or the id of a file or job. */
export interface Source {
  /** For messages. A link without what stands behind the `?`: that part can open the file. */
  shown: string;
  value: FileInput;
  /** Set for a file of this machine. */
  path?: string;
  /** Its result is called after this one. A link or an id has none: the API names what comes of it. */
  name?: string;
  /** The folder it had inside the folder or the pattern that was given, so that its result keeps it. */
  below: string;
  /** False for a link: what stands behind it can change. */
  fixed: boolean;
  /** What makes it this one and no other: its name and its bytes, or its address. */
  identity: () => Promise<string[]>;
}

export const infoOf = (path: string) => stat(path).catch(() => undefined);

/** Where these files lie, as `keyOf`. */
export const pathsOf = (sources: Source[]): Set<string> =>
  new Set(sources.flatMap(({ path }) => (path === undefined ? [] : [keyOf(path)])));

const sha256 = async (path: string): Promise<string> => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
};

const local = (path: string, below = ""): Source => {
  let known: { of: string; what: Promise<string[]> } | undefined;
  return {
    shown: path,
    value: fromPath(path),
    path,
    name: basename(path),
    below,
    fixed: true,
    identity: async () => {
      // In a run of hours a file can change between the first look at it and its turn.
      const info = await infoOf(path);
      const of = `${info?.size} ${info?.mtimeMs}`;
      if (known?.of !== of) known = { of, what: sha256(path).then((sum) => [basename(path), sum]) };
      return known.what;
    },
  };
};

/** A file that was found in a folder, by its path from there. The names of its folders become names for its result. */
const inside = (folder: string, path: string): Source =>
  local(resolve(folder, path), dirname(path) === "." ? "" : oneLine(dirname(path)));

const linked = (text: string): Source => {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new UsageError("One of the https:// links is not an address.");
  }
  return {
    shown: `${url.origin}${url.pathname}`,
    value: text,
    below: "",
    fixed: false,
    identity: async () => [text],
  };
};

/** What comes through the pipe. Its name says what it is, because nothing else does. */
export const pipedIn = (pipe: PipedFile, format: unknown): Source => {
  const ending = String(format ?? "")
    .toLowerCase()
    .replace(/^\./, "");
  if (!/^\w+$/.test(ending)) throw new UsageError("Say with --from what comes through the pipe, such as --from docx.");
  pipe.take();
  const name = `stdin.${ending}`;
  let known: Promise<string[]> | undefined;
  return {
    shown: "-",
    value: { name, blob: () => fromPath(pipe.path).blob() },
    name,
    below: "",
    fixed: true,
    identity: () => {
      known ??= sha256(pipe.path).then((sum) => [name, sum]);
      return known;
    },
  };
};

/** A single file, a link or an id. Undefined when the text is none of them. */
export const sourceOf = async (text: string, cwd: string): Promise<Source | undefined> => {
  // As a path it would be the current folder, with everything in it.
  if (text.trim() === "") throw new UsageError("One of the files has an empty name. Is a variable not set?");
  if (/^https:\/\//i.test(text)) return linked(text);
  const other = text.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (other) throw new UsageError(`A link has to start with https://, not ${other[1]}://.`);
  const path = resolve(cwd, text);
  if ((await infoOf(path))?.isFile()) return local(path);
  if (!/^(file|job)_[A-Za-z0-9]+$/.test(text)) return undefined;
  return { shown: text, value: text, below: "", fixed: true, identity: async () => [text] };
};

/** What decides which files a folder or a pattern gives. */
export interface FolderRules {
  /** Where the results go: a folder, or a file. What is there is a result, not an input, unless somebody names it. */
  out: { folder?: string; file?: string };
  /** The results need a place, and nobody said where. */
  needsOut: boolean;
  /** Of these endings, the ones that fit the tool. */
  fits: (endings: string[]) => Promise<ReadonlySet<string>>;
  /** What fits, in words, such as `that merge-pdf takes`. */
  wanted: string;
  warn: (text: string) => void;
  /** Patterns of files that stay out, although they were found or named. */
  exclude: string[];
  /** Files of ours, such as a record, that are no input wherever they lie. As `keyOf`. */
  skip: ReadonlySet<string>;
  /** Files can still come, so finding none is no mistake. */
  mayBeEmpty: boolean;
  /** The file that `-` stands for. */
  piped: () => Source;
  /** Is told what found nothing, in the place of an error. */
  nothingFound?: ((text: string) => void) | undefined;
}

const endingOf = (path: string): string => extname(path).slice(1).toLowerCase();

/** `page-2` comes before `page-10`, and the order is the same on every machine. */
const { compare } = new Intl.Collator("en", { numeric: true });
const byName = (a: string, b: string): number => compare(a, b) || (a < b ? -1 : 1);

/** The packages that a project has installed. With them `**\/*.md` would be thousands of files that nobody means. */
const PACKAGES = "**/node_modules/**";

const FIND = {
  onlyFiles: true,
  expandDirectories: false,
  // A symbolic link leads elsewhere, perhaps to a file that nobody meant to send. It is followed when it is named.
  followSymbolicLinks: false,
} as const;

type Rules = FolderRules & { exclusion: Exclusion };

/** What a pattern finds in a folder, without what lies where the results go. The hint is for when that is all, and `held`
 * is what --exclude has left out. */
const search = async (
  pattern: string,
  folder: string,
  rules: Rules,
): Promise<{ files: string[]; held: string[]; hint: string }> => {
  const { out, skip } = rules;
  const ignore = pattern.includes("node_modules") ? [] : [PACKAGES];
  const find = (caseSensitiveMatch: boolean) => glob(pattern, { ...FIND, cwd: folder, caseSensitiveMatch, ignore });
  const found = await find(true);
  // With the separator at the end, so that `out` is not the beginning of `outside`.
  const here = keyOf(join(folder, sep));
  const results = keyOf(join(out.folder ?? folder, sep));
  // Its own results would be new files for it, without end.
  if (rules.mayBeEmpty && out.folder && results === here)
    throw new UsageError("--watch needs a folder of its own for the results, such as --out done.");
  const isResult = (one: string) => {
    const key = keyOf(resolve(folder, one));
    return key === keyOf(out.file ?? "") || (results !== here && results.startsWith(here) && key.startsWith(results));
  };
  const isInput = (one: string) => !isResult(one) && !skip.has(keyOf(resolve(folder, one)));
  const files: string[] = [];
  const held: string[] = [];
  for (const one of found.filter(isInput).sort(byName))
    (rules.exclusion.holds(resolve(folder, one), folder) ? held : files).push(one);
  let hint = found.some(isResult) ? " Files that lie where the results go do not count." : "";

  if (/[a-z]/i.test(extname(pattern))) {
    const known = new Set(found);
    // Only for the ending: a whole name in capital letters can be another file on purpose.
    const loud = (await find(false))
      .filter((one) => !known.has(one) && isInput(one) && extname(one) !== extname(one).toLowerCase())
      .filter((one) => rules.exclusion.rulesFor(resolve(folder, one), folder).length === 0)
      .sort(byName);
    const [first] = loud;
    if (first) {
      const [is, them] = loud.length === 1 ? ["its ending is", "it"] : ["their endings are", "them"];
      const text = `${plural(loud.length, "file")} left out, because ${is} in capital letters, such as ${first}. A pattern with *${extname(first)} finds ${them}.`;
      if (files.length + held.length > 0 || rules.mayBeEmpty) rules.warn(text);
      else hint += ` ${text}`;
    }
  }
  return { files, held, hint };
};

/** Finding nothing is a slip, unless somebody said that it is not. */
const noneFor = (text: string, { mayBeEmpty, nothingFound }: FolderRules): void => {
  if (nothingFound) nothingFound(text);
  else if (!mayBeEmpty) throw new UsageError(text);
};

const filesIn = async (text: string, folder: string, rules: Rules): Promise<Source[]> => {
  if (rules.needsOut) throw new UsageError(`${text} is a folder: say with --out where the results go.`);
  const { files: all, held, hint } = await search("**/*", folder, rules);
  const fittingOf = (files: string[]) => rules.fits([...new Set(files.map(endingOf))]);
  const fitting = await fittingOf(all);
  const taken = all.filter((one) => fitting.has(endingOf(one)));
  // What --exclude has emptied is no slip: the other files go on, and without any `expandInputs` says so.
  const isEmptied = async () => {
    if (held.length === 0 || all.length === 0) return held.length > 0;
    const those = await fittingOf(held);
    return held.some((one) => those.has(endingOf(one)));
  };
  if (taken.length === 0 && !(await isEmptied())) noneFor(`There is no file in ${text} ${rules.wanted}.${hint}`, rules);
  if (taken.length < all.length) {
    const left = all.filter((one) => !fitting.has(endingOf(one)));
    const kinds = [...new Set(left.map((one) => extname(one).toLowerCase() || "no ending"))].sort();
    const shown = kinds.length > 6 ? [...kinds.slice(0, 6), "…"] : kinds;
    rules.warn(`${left.length} ${left.length === 1 ? "file" : "files"} in ${text} left out (${shown.join(", ")}).`);
  }
  return taken.map((one) => inside(folder, one));
};

/** The files that fit a pattern. Folders at its beginning that are there are meant as they are called. */
const filesLike = async (text: string, cwd: string, rules: Rules): Promise<Source[]> => {
  // In a pattern a backslash means something else than between two folders of Windows.
  const parts = (process.platform === "win32" ? text.replaceAll("\\", "/") : text).split("/");
  const folderOf = (depth: number) => (depth === 0 ? cwd : resolve(cwd, `${parts.slice(0, depth).join("/")}/`));
  let depth = parts.length - 1;
  while (depth > 0 && !(await infoOf(folderOf(depth)))?.isDirectory()) depth--;
  const folder = folderOf(depth);
  const { files, held, hint } = await search(withPlainParentheses(parts.slice(depth).join("/")), folder, rules);
  if (files.length === 0 && held.length === 0) noneFor(`No files match "${quotable(text)}".${hint}`, rules);
  return files.map((one) => inside(folder, one));
};

/** What the arguments stand for: files, folders, patterns, links and ids, each of them once. */
export const expandInputs = async (texts: string[], cwd: string, given: FolderRules): Promise<Source[]> => {
  const exclusion = new Exclusion(given.exclude, cwd);
  const rules = { ...given, exclusion };
  const found = new Map<string, Source>();
  const add = (source: Source) => {
    const key = source.path ?? (typeof source.value === "string" ? source.value : source.shown);
    if (!found.has(key)) found.set(key, source);
  };
  for (const text of texts) {
    const one = text === "-" ? rules.piped() : await sourceOf(text, cwd);
    if (one) {
      // A shell makes many names of `docs/*`, so names are held back as well.
      if (one.path === undefined || !(rules.skip.has(keyOf(one.path)) || exclusion.holds(one.path))) add(one);
      continue;
    }
    const path = resolve(cwd, text);
    if ((await infoOf(path))?.isDirectory()) {
      (await filesIn(text, path, rules)).forEach(add);
      continue;
    }
    if (!isDynamicPattern(text)) {
      noneFor(`No file at ${resolve(cwd, quotable(text))}.`, { ...rules, mayBeEmpty: false });
      continue;
    }
    (await filesLike(text, cwd, rules)).forEach(add);
  }
  if (found.size === 0 && exclusion.count > 0) noneFor("--exclude leaves out every file.", rules);
  else if (found.size === 0 && !rules.nothingFound) noneFor("There is only the record of this command here.", rules);
  if (exclusion.count > 0) rules.warn(`${plural(exclusion.count, "file")} left out by --exclude.`);
  for (const one of found.size > 0 ? exclusion.unused : []) rules.warn(`--exclude "${one}" fits none of the files.`);
  return [...found.values()];
};

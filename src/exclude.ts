// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { isAbsolute, parse, posix, relative, resolve, sep } from "node:path";
import picomatch from "picomatch";
import { escapePath } from "tinyglobby";

/** As `--exclude` compares paths: with `/`, and with one way to write each letter. */
const plainOf = (path: string): string => path.split(sep).join("/").normalize();

/** What a path of a machine begins with, or that of a share, says nothing here. */
const withoutRoot = (path: string): string => path.replace(/^\/+/, "");

/** Parentheses are part of a name, as in `IMG (*).jpg`. They group only in `!(a)` and with a choice, as in `@(a|b)`. */
export const withPlainParentheses = (pattern: string): string => {
  const groups: boolean[] = [];
  return pattern.replace(/\\.|!\(|[@+*?]\((?=[^()]*\|)|[()]/g, (found) => {
    if (found.startsWith("\\")) return found;
    if (found !== ")") groups.push(found.length === 2);
    const isGroup = found === ")" ? groups.pop() : groups.at(-1);
    return isGroup ? found : `\\${found}`;
  });
};

/** `a/b/c.docx` gives `a`, `a/b` and itself: what is in a folder stays out with it. */
const withFolders = (path: string): string[] => {
  const parts = path.split("/");
  return parts.map((_, at) => parts.slice(0, at + 1).join("/")).filter((one) => one !== "");
};

/**
 * What `--exclude` holds back. A name without a `/` stands for a file or a folder at any depth. A path begins in the
 * folder that is searched, or in the current one: people write it both ways, and what was meant must not be sent. For
 * that reason too, capital letters make no difference, and each file is compared by its own path, however it was found.
 */
export class Exclusion {
  private readonly rules: { text: string; fits: (path: string) => boolean; isWhole: boolean }[];
  private readonly used = new Set<string>();
  private readonly held = new Set<string>();

  constructor(
    texts: string[],
    private readonly cwd: string,
  ) {
    // `C:` and `/a/b`, or nothing and `/a/b`.
    const root = plainOf(parse(cwd).root).replace(/\/+$/, "");
    const folder = plainOf(cwd).slice(root.length) || "/";
    this.rules = texts.map((text) => {
      // First as short as it can be, and only then looked at: `./../a` leads out of this folder as well.
      const short = posix.normalize(plainOf(text)).replace(/(.)\/+$/, "$1");
      const isOut = !isAbsolute(text) && /^\.\.?(\/|$)/.test(short);
      const isWhole = isOut || isAbsolute(text);
      /** On Windows a path from `\\` on begins at the drive of the current folder, and no `..` leads out of a drive. */
      const whole = (written: (part: string) => string) => {
        const path = isOut ? written(root) + posix.join(written(folder), short) : plainOf(resolve(cwd, text));
        return withoutRoot(path.replace(/(.)\/+$/, "$1")) || "**";
      };
      const inside = short.includes("/") ? short : `**/${short}`;
      const pattern = withPlainParentheses(isWhole ? whole(escapePath) : inside);
      const isLike = picomatch(pattern, { dot: true, nocase: true, nonegate: true, windows: false });
      // A name can hold what means something in a pattern, as in `[2024-01] a.docx`.
      const literal = (isWhole ? whole((part) => part) : short).toLowerCase();
      const isSame = (path: string) =>
        path === literal || (!isWhole && !short.includes("/") && path.endsWith(`/${literal}`));
      return { text, isWhole, fits: (path) => isLike(path) || isSame(path.toLowerCase()) };
    });
  }

  /** True when the file stays out. `folder`: where it was searched, for one that was not named. */
  holds(path: string, folder = this.cwd): boolean {
    const by = this.rulesFor(path, folder);
    for (const text of by) this.used.add(text);
    if (by.length > 0) this.held.add(path);
    return by.length > 0;
  }

  /** The patterns that fit a file. This alone does not count it. */
  rulesFor(path: string, folder = this.cwd): string[] {
    if (this.rules.length === 0) return [];
    const ways = [this.cwd, folder].map((from) => plainOf(relative(from, path)));
    // On Windows there is no way from one drive to another, so it is the whole path. That says where it lies as well.
    const below = new Set(
      ways.map((way) => way.replace(/^(\.\.\/)+/, "").replace(/^[a-z]:\//i, "")).flatMap(withFolders),
    );
    const whole = withFolders(withoutRoot(plainOf(path)));
    return this.rules.filter(({ isWhole, fits }) => (isWhole ? whole : [...below]).some(fits)).map(({ text }) => text);
  }

  /** How many files stay out. */
  get count(): number {
    return this.held.size;
  }

  /** Those that fit nothing. A slip in a pattern sends what was meant to stay. */
  get unused(): string[] {
    return this.rules.map(({ text }) => text).filter((text) => !this.used.has(text));
  }
}

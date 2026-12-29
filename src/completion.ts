// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import type { Novitora } from "@novitora/sdk/node";
import type { Command, Option } from "commander";
import type { Schema, Tool } from "./plan.js";
import { EVENTS, TEST_EVENT } from "./webhooks/events.js";

/** What the Tab key offers: a word, and what it means. */
type Offer = [word: string, about?: string];
/** Offers, or undefined where a path stands: those the shell knows best. */
type Offers = Offer[] | undefined;

const DAY_MS = 24 * 60 * 60_000;
/** Somebody waits with a finger on the key. */
const PATIENCE_MS = 3_000;

/** The folder in which a system keeps what can be fetched again. */
const cacheFolder = (env: Record<string, string | undefined>): string => {
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, "novitora");
  const home = env.HOME || homedir();
  if (process.platform === "win32")
    return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "novitora", "cache");
  return process.platform === "darwin" ? join(home, "Library", "Caches", "novitora") : join(home, ".cache", "novitora");
};

/** The names of the API, each kept for a day. Without a network the old ones are better than none. */
const namesOf = (client: Novitora, env: Record<string, string | undefined>, signal: AbortSignal) => {
  const options = { retries: false, signal };
  const kept = async <T>(name: string, fetch: () => Promise<T>): Promise<T | undefined> => {
    const place = createHash("sha256").update(`${client.baseURL} ${name}`).digest("hex").slice(0, 32);
    const path = join(cacheFolder(env), `${place}.json`);
    const read = async () => JSON.parse(await readFile(path, "utf8")) as T;
    const age = await stat(path).then(
      ({ mtimeMs }) => Date.now() - mtimeMs,
      () => Number.POSITIVE_INFINITY,
    );
    // A file of this very millisecond can seem to come from the next one.
    if (Math.abs(age) < DAY_MS) {
      try {
        return await read();
      } catch {
        // Not whole: fetched anew.
      }
    }
    let fresh: T;
    try {
      fresh = await fetch();
    } catch {
      return read().catch(() => undefined);
    }
    const partial = `${path}.${randomBytes(6).toString("hex")}`;
    try {
      await mkdir(cacheFolder(env), { recursive: true });
      await writeFile(partial, JSON.stringify(fresh));
      await rename(partial, path);
    } catch {
      await rm(partial, { force: true }).catch(() => {});
    }
    return fresh;
  };
  const all = async <T>(pages: AsyncIterable<T>): Promise<T[]> => {
    const found: T[] = [];
    for await (const one of pages) found.push(one);
    return found;
  };
  return {
    tools: async () => (await kept("tools", () => all(client.tools.list({}, options)))) ?? [],
    formats: async () => (await kept("formats", () => all(client.formats.list({}, options)))) ?? [],
    tool: (name: string): Promise<Tool | undefined> => kept(`tool ${name}`, () => client.tools.get(name, {}, options)),
  };
};
type Names = ReturnType<typeof namesOf>;

/** What stands on the line before the word that is being written. */
interface Line {
  command: Command;
  /** The words that are no flags and no values of flags. */
  plain: string[];
  /** The values of flags, by the long name of the flag without its dashes. */
  given: Map<string, string>;
  /** The flag whose value comes next. */
  open: Option | undefined;
  /** True behind `--`: nothing is a flag any more. */
  isPlain: boolean;
}

const flagOf = (command: Command, word: string): Option | undefined =>
  command.options.find(({ long, short }) => long === word || short === word);
const takesValue = (option: Option | undefined): option is Option =>
  option?.required === true || option?.optional === true;
const nameOf = (option: Option): string => option.long?.replace(/^--/, "") ?? "";

const readLine = (program: Command, words: string[]): Line => {
  const line: Line = { command: program, plain: [], given: new Map(), open: undefined, isPlain: false };
  for (const word of words) {
    if (line.open) {
      line.given.set(nameOf(line.open), word);
      line.open = undefined;
    } else if (line.isPlain) line.plain.push(word);
    else if (word === "--") line.isPlain = true;
    else if (word.startsWith("-") && word !== "-") {
      const [flag = "", value] = word.split(/=(.*)/s);
      const option = flagOf(line.command, flag);
      if (!takesValue(option)) continue;
      if (value === undefined) line.open = option;
      else line.given.set(nameOf(option), value);
    } else {
      const next = line.plain.length === 0 && line.command.commands.find((one) => one.name() === word);
      if (next) line.command = next;
      else line.plain.push(word);
    }
  }
  return line;
};

/** The tool that the line names, `convert` also by its short command. */
const toolOn = ({ command, plain }: Line): string | undefined => {
  if (command.name() === "convert") return "convert";
  return command.registeredArguments[0]?.name() === "tool" ? plain[0] : undefined;
};

const optionsOf = (tool: Tool): [string, NonNullable<Schema["properties"]>[string]][] => {
  const files = new Set(tool.file_fields.map(({ name }) => name));
  return ([tool.input_schema, tool.settings_schema] as Schema[])
    .flatMap(({ properties = {} }) => Object.entries(properties))
    .filter(([name]) => !files.has(name));
};

/** `quality=`, and behind it the values that the option has. */
const pairs = async (names: Names, line: Line, word: string): Promise<Offers> => {
  const tool = await names.tool(toolOn(line) ?? "");
  if (!tool) return [];
  const [name = "", value] = word.split(/=(.*)/s);
  const options = optionsOf(tool);
  if (value === undefined) return options.map(([one, { description }]) => [`${one}=`, description]);
  const field = options.find(([one]) => one === name)?.[1];
  const values = field?.enum ?? field?.["x-extensible-enum"] ?? (field?.type === "boolean" ? ["true", "false"] : []);
  return values.map((one) => [`${name}=${one}`]);
};

const formats = async (names: Names, line: Line, isTarget: boolean): Promise<Offers> => {
  const all = await names.formats();
  if (!isTarget) return all.map(({ name }) => [name]);
  // What the file on the line can become. When nobody knows that, everything that something can become.
  const files = line.command.name() === "convert" ? line.plain : line.plain.slice(1);
  const from = line.given.get("from") ?? extname(files[0] ?? "").slice(1);
  const known = all.find(({ name }) => name === from.toLowerCase().replace(/^\./, ""));
  return [...new Set(known ? known.converts_to : all.flatMap(({ converts_to }) => converts_to))].map((one) => [one]);
};

const toolNames = async (names: Names): Promise<Offers> =>
  (await names.tools()).map(({ name, title }) => [name, title]);

const valuesOf = async (names: Names, line: Line, option: Option, word: string): Promise<Offers> => {
  switch (nameOf(option)) {
    case "to":
      // That of `listen` and `trigger` is an address.
      return option.flags.includes("<format>") ? formats(names, line, true) : [];
    case "from":
      return formats(names, line, false);
    case "tool":
      return toolNames(names);
    case "option":
      return pairs(names, line, word);
    case "option-env":
      return word.includes("=") ? [] : pairs(names, line, word);
    case "file": {
      if (word.includes("=")) return undefined;
      const [, ...beside] = (await names.tool(toolOn(line) ?? ""))?.file_fields ?? [];
      return beside.filter(({ name }) => name !== "files").map(({ name }) => [`${name}=`]);
    }
    case "events":
      return EVENTS.map((one) => [one]);
    case "out":
      return undefined;
    default:
      return option.argChoices?.map((one) => [one]) ?? [];
  }
};

const offersFor = async (program: Command, names: Names, before: string[], word: string): Promise<Offers> => {
  const line = readLine(program, before);
  if (line.open) return valuesOf(names, line, line.open, word);
  const { command, plain, isPlain } = line;
  if (!isPlain && word.startsWith("-")) {
    const [, flag = "", value] = word.match(/^(--[^=]+)=(.*)$/s) ?? [];
    const option = flagOf(command, flag);
    if (value !== undefined && takesValue(option))
      return (await valuesOf(names, line, option, value))?.map(([one, about]) => [`${flag}=${one}`, about]);
    return [
      ...command.options
        .filter(({ hidden }) => !hidden)
        .map(({ long, description }): Offer => [long ?? "", description]),
      ["--help", "show how it is used"],
    ];
  }
  if (command.commands.length > 0 && plain.length === 0)
    return command.commands.map((one) => [one.name(), one.description()]);
  const wanted = command.registeredArguments;
  const argument = wanted[plain.length] ?? wanted.find(({ variadic }) => variadic);
  if (argument?.name() === "tool") return toolNames(names);
  if (argument?.name() === "type") return [...EVENTS, TEST_EVENT].map((one) => [one]);
  return argument?.variadic ? undefined : (argument?.argChoices?.map((one) => [one]) ?? []);
};

/** Bash takes `=` for a word of its own, so `quality=7` comes as three. */
const joined = (words: string[]): string[] => {
  const whole: string[] = [];
  words.forEach((word, at) => {
    const isValue = words[at - 1] === "=" && at > 1;
    if (whole.length > 0 && (word === "=" || isValue)) whole.push(`${whole.pop()}${word}`);
    else whole.push(word);
  });
  return whole;
};

/**
 * What a shell asks for when somebody presses Tab. The first line says `files` or `words`. Behind `files` comes what stands
 * before the path, such as `--out=`. Each word stands on a line of its own, with a tab before what it means. Only plain words come through: the shell writes them into the line.
 */
export const complete = async (
  program: Command,
  [shell = "", ...rest]: string[],
  client: Novitora,
  env: Record<string, string | undefined>,
  signal: AbortSignal,
): Promise<string> => {
  const isBash = shell === "bash";
  const given = rest[0] === "--" ? rest.slice(1) : rest;
  const words = isBash ? joined(given) : given;
  // PowerShell drops an empty word on its way here, so it sends a space.
  const word = (words.pop() ?? "").trim();
  // All questions together: a list can come in many pages.
  const patience = AbortSignal.any([signal, AbortSignal.timeout(PATIENCE_MS)]);
  const offers = await offersFor(program, namesOf(client, env, patience), words, word);
  if (!offers) {
    // Only what is no path yet: a folder can have a `=` in its name too. Bash and PowerShell find that out themselves.
    const isField = ["-F", "--file"].includes(words.at(-1) ?? "");
    const [before = ""] = word.match(isField ? /^\w+=/ : /^(--file=\w+=|--[\w-]+=)/) ?? [];
    return ["zsh", "fish"].includes(shell) ? `files\n${before}\n` : "files\n";
  }
  // Bash replaces only what stands behind the last `=`.
  const cut = isBash ? word.lastIndexOf("=") + 1 : 0;
  const lines = offers
    .filter(([one]) => one.startsWith(word) && /^[\w.=-]+$/.test(one))
    .map(([one, about = ""]) => {
      const [first = ""] = about.replace(/[\p{Cc}`$\\]/gu, " ").split(/(?<=[.:]) /);
      return `${one.slice(cut)}\t${first.length > 80 ? `${first.slice(0, 79)}…` : first}\n`;
    });
  return `words\n${lines.join("")}`;
};

const BASH = `# novitora: what the Tab key offers in bash. Load it with: source <(novitora completion bash)
_novitora() {
  local line kind=""
  COMPREPLY=()
  while IFS= read -r line; do
    if [ -z "$kind" ]; then kind="$line"; else COMPREPLY+=("\${line%%$'\\t'*}"); fi
  done < <(novitora __complete bash -- "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null)
  if [ "$kind" = files ]; then
    # Nothing is offered from here: bash completes the path itself, and puts a backslash before what is special in it.
    compopt -o default 2>/dev/null
  elif [ "\${#COMPREPLY[@]}" -gt 0 ] && [[ "\${COMPREPLY[0]}" == *= ]]; then
    compopt -o nospace 2>/dev/null
  fi
  return 0
}
# The bash of macOS has no compopt, so there a path is offered wherever nothing else fits.
if type compopt >/dev/null 2>&1; then
  complete -F _novitora novitora
else
  complete -o default -F _novitora novitora
fi
`;

const ZSH = `#compdef novitora
# novitora: what the Tab key offers in zsh. Load it behind compinit with: source <(novitora completion zsh)
_novitora() {
  local line word
  local -a lines open closed about_open about_closed
  lines=("\${(@f)$(novitora __complete zsh -- "\${(@)words[2,CURRENT]}" 2>/dev/null)}")
  if [[ "$lines[1]" == files ]]; then
    [[ -n "$lines[2]" ]] && compset -p \${#lines[2]}
    _files
    return
  fi
  for line in "\${(@)lines[2,-1]}"; do
    word="\${line%%$'\\t'*}"
    [[ -n "$word" ]] || continue
    if [[ "$word" == *= ]]; then
      open+=("$word"); about_open+=("$word  \${line#*$'\\t'}")
    else
      closed+=("$word"); about_closed+=("$word  \${line#*$'\\t'}")
    fi
  done
  (( $#open )) && compadd -S '' -l -d about_open -a open
  (( $#closed )) && compadd -l -d about_closed -a closed
  (( $#open + $#closed ))
}
if [[ "$funcstack[1]" == _novitora ]]; then _novitora "$@"; else compdef _novitora novitora; fi
`;

const FISH = `# novitora: what the Tab key offers in fish. Load it with: novitora completion fish | source
function __novitora_complete
  set -l words (commandline -opc)
  set -l word (commandline -ct)
  set -l lines (novitora __complete fish -- $words[2..-1] "$word" 2>/dev/null)
  if test "$lines[1]" = files
    set -l before "$lines[2]"
    set -l start (math (string length -- "$before") + 1)
    for path in (__fish_complete_path (string sub -s $start -- "$word"))
      printf '%s%s\\n' "$before" $path
    end
  else
    printf '%s\\n' $lines[2..-1]
  end
end
complete -c novitora -f -a '(__novitora_complete)'
`;

const POWERSHELL = `# novitora: what the Tab key offers in PowerShell.
# Load it with: novitora completion powershell | Out-String | Invoke-Expression
Register-ArgumentCompleter -Native -CommandName novitora -ScriptBlock {
  param($word, $line, $cursor)
  $words = @($line.CommandElements | Select-Object -Skip 1 |
    Where-Object { $_.Extent.EndOffset -lt $cursor } | ForEach-Object { $_.Extent.Text.Trim('"', "'") })
  $words += if ($word) { "$word" } else { ' ' }
  $lines = @(novitora __complete powershell '--' @words 2>$null)
  if ($lines.Count -lt 2 -or $lines[0] -eq 'files') { return }
  $lines | Select-Object -Skip 1 | ForEach-Object {
    $text, $about = $_ -split "\`t", 2
    if (-not $about) { $about = $text }
    [System.Management.Automation.CompletionResult]::new($text, $text, 'ParameterValue', $about)
  }
}
`;

export const SCRIPTS: Record<string, string> = { bash: BASH, zsh: ZSH, fish: FISH, powershell: POWERSHELL };

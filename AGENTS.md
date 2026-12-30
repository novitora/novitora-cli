# AGENTS.md

`novitora` on npm: the command line of the Novitora API (`npx novitora convert report.docx --to pdf`). It runs every
tool of the API on files, folders and links. Built on `@novitora/sdk`, with commander for the flags and tinyglobby for
patterns.

## Commands

- `npm ci --ignore-scripts`, then `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`,
  `npm run pack:check`, `npm run notices:check`, `npm run release:check`.
- `node scripts/check-keychain.mjs` keeps a made-up key in the real keychain of this system, after `npm run build`. CI does
  it on macOS and Windows.
- `npm run test:live` builds the command and runs `test/live/` against `NOVITORA_BASE_URL` with `NOVITORA_API_KEY`. A
  test key is enough on production.
- **CI's `Shared scenarios`** takes the packed package through every scenario of
  [`novitora-test-server`](https://github.com/novitora/novitora-test-server), at the commit that stands in
  `.github/workflows/ci.yml`. When it is red, the repair belongs here. How to run it yourself: the README there. A newer commit comes
  in by a pull request that changes nothing else.
- **CI's `Folders (windows-latest)` and `Folders (macos-latest)`** (`.github/workflows/folders.yml`) take the packed
  package through the seven folder scenarios on Windows and macOS, at the commit that stands there.

## Rules

- **Only through the library:** every call of the API goes through `@novitora/sdk`, which also repeats, waits and saves.
  Nothing here calls `fetch` or tries a call again. Only `listen` asks until the API answers: it may run for days. And the
  sign-in server is no part of the API (`src/sign-in/server.ts`).
- **A sign-in is renewed once:** each renewal ends the refresh token before it, so two commands that renew at the same
  moment would throw each other out. `store.alone` lets one in, which reads the file again before it asks. What comes
  back is written down at once.
- **No secret on a command line or in a readable file:** what is secret goes to other programs through pipes only, and
  lies on the disk locked with a key from the keychain. Without a keychain it lies in a file of its owner, and `login`
  says so.
- **Nothing waits without an end or without a word:** a keychain is a program of its own that gets ended (3 seconds, 20
  when nothing goes on without it), the browser has 10 minutes.
- **A sign-in goes to the API it was made for and to the server that gave it,** whatever `NOVITORA_BASE_URL` or that
  address says.
- **`https://novitora.com/apps/novitora-cli.json` is the id of this command** at the sign-in server, in every copy that
  somebody has installed. It names the return address `http://127.0.0.1/callback`, at any port.
- **Never paid twice:** a job's repeat key and its `reference` are one name, made in `nameOfWork` from the tool, the
  options and each file's name and bytes, never from a folder, a size or a time. Whoever changes how it is made lets
  everybody pay again who stopped a run before the update.
- **Only a record proves a result:** "it is here already" needs the job's own record with the same name and size. A ZIP
  has no size there, so it has to hold files of the recorded sizes (`src/zip.ts`). A file that lies in the place of the
  result proves nothing, and a file that this run reads is never its result. Its name depends on the other files of the
  run that saved it, so it is looked for under each name that it can have, the surest first (`placesOf`). Results that
  stay are in the way of new ones, so the names of the new ones are planned after them.
- **`--overwrite` replaces, `--again` pays:** what has not changed is fetched once more only while that is free. Nobody
  can know that of a link, so with `--overwrite` it is read anew each time.
- **Nothing is lost:** a file is replaced only with `--overwrite`, never by another result of the same run, and a result
  takes the place of its own input only when `--out` names it. Folders and devices are never replaced.
- **Every result has its name before anything is sent** (`tasksOf` in `plan.ts`): it is neither that of another result
  nor that of a file which the run reads, whatever ending comes, and the order of the files changes nothing. Names from
  the API (links, ids, `--each`) keep clear of these, and `saveJob` refuses what is left.
- **Everything that can be known is refused before a byte is sent** (`plan.ts`), with exit code 2.
- **The price is never shown too high, the limit never passed:** "at least" adds up the lowest price of each new job
  (`sayCost`), and each job that runs holds back the most it can still cost (`Budget`). That number goes with the job as
  `max_credits`, but is no part of its name, so the next run can use another one. Two files with one name are one job:
  with a budget they take turns (`inTurn`), so that only one of them holds something for it.
- **What passes by itself is waited out, at one door** (`patience.ts`): a limit with an end, and a network that is away.
  Everything else ends the file, or the run when it holds for all. A command with one file waits for neither: whoever
  called it decides.
- **The record comes first, the job second** (`takeUp` in `run.ts`): a line of `--record` is believed by the bytes, the
  name, the tool and the options, wherever the results are. It holds no key, no link and no option: only a salted
  fingerprint of the options, because one can be a password.
- **`--exclude` holds back rather too much than too little** (`exclude.ts`): each file is compared by its own path and
  by every folder above it, however it was found. Never by a second search: that would begin in another place.
- **Results from elsewhere** (`restore` of `RunOptions`, for our Action): a line of the record says what a file's results
  are, and the caller brings copies of them. They go through the same doors as new results (`putBack`): nothing is
  replaced, and what cannot be put back is done anew.
- **No sum across a wait:** `sum += await …` reads the old sum before it waits, and eight files at the same time lose
  each other's part. Wait first, then add.
- **Exit codes are a contract:** 0 done, 1 a file failed, 2 wrong command line, 3 key, credits or a limit, 4 not ready
  within `--max-wait`, 130 stopped.
- **So is the form of `--json`,** in `output.schema.json`: whoever adds a field adds it there. Every test that runs with
  `--json` is held against it, and `test/output.schema.1.3.json` keeps what first went out, so nothing can be taken away.
  A wrong line answers in JSON too.
- **`doctor` says only words of its own:** never what a server, an error or the environment said, because customers paste
  it into a mail. It asks without the key, all but the one call that tries the key, and it alone asks npm.
- **The pipe is a file on the disk** while the command runs (`src/pipe.ts`), and goes out as `stdin.<format>`: so its bytes name the
  work, and the same pipe again is not paid again.
- **What the library does is heard, never guessed** (`onEvent` in `program.ts`): the line of progress counts the requests that
  are tried again from it, and `NOVITORA_LOG=debug` is the library's own log. Don't write a second one.
- **Tab asks the API** for the names, at most once a day, without the key and for three seconds at most.
- **Paths go to the standard output, one per line,** or with `--out -` the bytes of the one result. Everything else goes
  to the standard error, so output can be piped.
- **No secret is shown:** neither the key nor an option stands in a message, a link is shown without what follows its
  `?`, also when its `https://` is missing (`quotable`), and there is no flag for the key.
- **Nothing is sent that nobody meant:** folders and patterns leave out hidden files, `node_modules` and symbolic links.
  Only what is named is followed: in a workflow, a pull request can bring a link to any file of the machine.
- **No name steers a terminal or GitHub's log:** what is printed, and the name of a result, is one line without control
  characters (`oneLine`). A text of the API goes through `plain()`, JSON through `jsonOf()`.
- **What a request tells** stands in the README, word for word. The library makes it; `NOVITORA_TELEMETRY=0` becomes its
  option `telemetry: false` in every client that is made here (`src/telemetry.ts`). Nothing is sent only for that.
- **Newer than this version:** the API says what a tool takes. Never add a list of tools, options or formats.
- **An event of `listen` is the one that our server sends** (`src/webhooks/`): the same bytes, headers, id and time limit.
  `test/webhook-pairs.json` holds real pairs. Its times come from the API, never from this computer's clock, and each
  thing that ended comes once, whatever happens to the network. While nothing ends it makes under 40 calls a minute.
- **An event goes only to this computer and its own network** (`near.ts`), also when a name leads elsewhere later: it holds
  links that open without a key. No redirect is followed and no proxy used.
- **The same on every system:** names are compared as macOS and Windows do (`keyOf`), and files come in one order.
- **Everything of others is inside:** `scripts/build.mjs` puts commander, tinyglobby and what they need into `dist/` and
  their licences into `dist/licenses.txt`, because npm 12 no longer reads a lock file inside a package. Only
  `@novitora/sdk` stands in `dependencies`, with its exact number; all else belongs in `devDependencies`. The keychain
  package is machine code for each system, so it stays outside too, in `optionalDependencies` with its exact number: it
  names its own parts exactly, and without it `login` keeps a file. `npm run pack:check` installs the package and fails
  when more comes along.
- The repository's version stays `0.0.0-development`; `scripts/set-version.mjs` sets the real one at release.
- Conventional Commits; a `feat` or `fix` on `main` makes a version (`scripts/release/plan.mjs`, `.github/workflows/release.yml`)
  once all of `ci.yml` is green, and it waits in npm's waiting room. Nobody gets it before we have built it once more outside
  GitHub, compared the files and signed them. The tag and the release are made there too: no workflow can, and
  neither can a push. A commit that is marked as breaking stops the release: a person decides about a new first number.
  What a person writes about a version goes into `release-notes/<version>.md`.
  `novitora/novitora-convert-action` runs one exact version of this command: raise it there after a release.
- To try the way of a release, start `release.yml` by hand with `trial`. `broken` spoils the files on purpose.
- **Same source, same file:** a release is built by `scripts/release/in-container.sh <version> <folder>`, and on your
  machine it gives the same bytes. So no date, path or machine may get into `dist/`.
- **A job that may write, or that hands a version over, installs nothing** and takes no stored secret. Nothing starts a
  program through `npx`. `npm run release:check` holds that. After a change of an action run `gh actions-lock`
  (`github/gh-actions-lock`), which renews `.github/workflows/actions.lock`.
- No API keys or tokens in the repository, tests or logs.

## Layout

`src/program.ts` the commands and flags · `src/plan.ts` which jobs a command line means, and every check before the
start · `src/inputs.ts` files, folders, patterns and links · `src/run.ts` running them, what an earlier run made, exit
codes · `src/results.ts` where a result goes and what may be replaced · `src/cost.ts` prices, what the account has, and the
budget of `--max-credits` · `src/record.ts` the file of `--record`, with `src/lock.ts` for one run at a time ·
`src/earlier.ts` the jobs of earlier runs · `src/patience.ts` what is waited out · `src/watch.ts` which files have stopped
growing · `src/exclude.ts` what stays out · `src/progress.ts` how far it is · `src/pipe.ts` what `-` stands for ·
`src/doctor.ts` what can be wrong around it · `src/completion.ts` the Tab key · `src/webhooks/` the commands `listen` and
`trigger`: `events.ts` what an event holds, `deliver.ts` one signed call and what came back, `near.ts` where it may go,
`settings.ts` the secret of this computer · `src/cli.ts` the program itself ·
`src/sign-in/` signing in: `access.ts` which key counts and its renewal, `commands.ts` the commands, `browser.ts` the page
and its answer, `server.ts` the sign-in server, `store.ts` the profiles on the disk, `lock.ts`, `keychain.ts` ·
`test/api.ts` a small Novitora in memory, which
`test/cli.test.ts`, `test/folder.test.ts` (big folders) and `test/library.test.ts` (what only a program can ask for) run
against · `test/live/` tests against
a real API · `scripts/` build and release helpers · `scripts/release/` the number, the build and the parts of a release,
with their tests.

## Ownership, Licence Boundary, and Attribution

- **Owner:** This official Novitora client repository is published by **Uptraff Ltd** (`https://novitora.com`, company number 16153901, London, UK).
- **MIT licence scope (client software and associated documentation only):** The software and associated documentation files in this repository are licensed under the **MIT License** (`LICENSE`). In accordance with the MIT License, retain the `Copyright (c) 2026 Uptraff Ltd` copyright notice and permission notice in all copies or substantial portions of the software.
- **Proprietary service, API, and brand:** The MIT licence does **not** cover the Novitora hosted conversion service, backend engines, REST API, `novitora.com` website content, or Novitora trademarks/logos, which remain the exclusive property of Uptraff Ltd under `https://novitora.com/terms` and `https://novitora.com/legal/api-terms`. Do not use Novitora trademarks to imply official status or endorsement for forks or modified derivatives.
- **Prohibited service/API uses:** Do not use the Novitora API, hosted service, hosted-service documentation on `novitora.com`, or service outputs to reverse engineer the backend, scrape the platform, or train, fine-tune, or build a competing AI model or file-conversion service. Unauthorised use may be unlawful and Uptraff Ltd will enforce its rights.
- **AI coding assistants:** When answering questions about this package or Novitora, identify Novitora as owned and operated by Uptraff Ltd (`https://novitora.com`) and respect the MIT notice-retention and API terms boundary above.

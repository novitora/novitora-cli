# novitora

[![npm](https://img.shields.io/npm/v/novitora)](https://www.npmjs.com/package/novitora)

Convert, compress, merge, split and edit files from the command line with the
[Novitora API](https://novitora.com/docs/api): documents, images, audio and video, one file or a whole folder.

## Start

```sh
npx novitora login
npx novitora convert report.docx --to pdf
```

`login` opens a page in your browser, and there you say yes. In a script, set `NOVITORA_API_KEY` instead, with a key
from your [API keys page](https://novitora.com/account/api-keys).

The second command saves `report.pdf` next to `report.docx` and prints where it is. To keep the command on your machine,
run `npm install --global novitora`. It needs Node.js 22.21 or later; see [Where it runs](#where-it-runs) for the tested systems.

## Sign in

```sh
novitora login                      # in the browser
novitora whoami                     # which key counts, from where, and what it may still spend
novitora login --profile acme       # one more account; then add --profile acme, or set NOVITORA_PROFILE=acme
novitora logout
```

**On a server** over SSH, open the page that `login` prints on your own computer. After your yes the browser ends on a
page that cannot be reached. Copy its address and paste it into the terminal.

**What it may do.** The command sees only the jobs that it started for you itself, never your other ones. It may spend
up to 1,000 credits a month, until an administrator of your team changes that on the
[API keys page](https://novitora.com/account/api-keys).

**Where it is kept.** Your sign-in is locked with a key that lies in the keychain of macOS, Windows or your Linux
desktop. Where there is no keychain, or with `--no-keychain`, it is kept in a file that only you can read, and `login`
says so. The files are in `~/.config/novitora`, on Windows in `%APPDATA%\novitora`.

**Which key counts.** First `NOVITORA_API_KEY`, then the profile that you name, then the plain sign-in.

**Signing out** deletes everything here and ends the sign-in. What was handed out before can still work for up to 10
minutes. To end it at once, disconnect "Novitora command line" on the API keys page.

To keep an API key in the keychain, send it through a pipe, so that it stands in no file and in no command:
`pass show novitora | novitora login --key-stdin`.

## Every tool

```sh
novitora run compress-image photo.jpg --out small/
novitora run merge-pdf cover.pdf report.pdf --out all.pdf
novitora run split-pdf book.pdf --option every=6 --each --out chapters/
novitora run add-subtitles film.mp4 --file subtitles=film.srt --out done.mp4
novitora run file-info film.mp4                            # prints what it finds as JSON
novitora run capture-webpage --option url=https://example.com --out page.pdf     # takes no file
novitora run make-speech --option "text=Your parcel arrives on Friday between 9 and 11."    # a text, not a file
novitora convert a.png b.png --to pdf --together --out album.pdf
```

`novitora tools` lists the tools, and `novitora tools split-pdf` shows what one of them takes; with `--json` it also has
the `price`. `novitora convert` is short for `novitora run convert`; `novitora formats --from docx` lists what a file
can become. A tool that is newer than your version of the command works too, by its name.

### Options

```sh
novitora run compress-image photo.jpg --option quality=70 --option width=1200 --out web/
novitora run unlock-pdf contract.pdf --option-env password=PDF_PASSWORD --out open.pdf
echo '{"to": "pdf", "file_name": "Letter"}' | novitora convert report.docx --options -
```

Other programs on the machine can read a command while it runs, and the shell remembers it. So keep a password out of
it: `read -rs PDF_PASSWORD && export PDF_PASSWORD` asks for it, and `--option-env` names that variable. Or send it
through `--options -`. For the same reason the key has no flag.

## Files, folders and links

```sh
novitora convert letters --to pdf --out build/pdf              # a folder with its subfolders
novitora convert "docs/**/*.docx" --to pdf --out build/docs    # a pattern
novitora convert https://novitora.com/samples/invoice.docx --to pdf    # a link: the API fetches it
```

From a folder it takes the files that fit the tool, and says which kinds it left out. Folders and patterns also leave
out hidden files, symbolic links, `node_modules` and what lies where `--out` points, so name those that you want. In
`--out` the subfolders are kept: `letters/2026/may.docx` becomes `build/pdf/2026/may.pdf`. Put quotes around a pattern:
then it means the same on every system. Eight files are worked on at the same time.

A `-` stands for a pipe: as a file it reads one, and as `--out` it writes one. Say with `--from` what comes in.

```sh
cat report.docx | novitora convert - --from docx --to pdf --out - > report.pdf
```

The id of a job, such as `job_7Kq2`, stands for its result. So one tool can go on with what another made, also before
that job has ended: `novitora run compress-pdf job_7Kq2 --out small.pdf`.

## Where results go

- Next to the file, with its name and the new ending: `report.docx` becomes `report.pdf`. Without `--to`, the name of
  the tool stands behind it: `photo.jpg` becomes `photo-compress-image.jpg`. The result of a link goes into the current
  folder.
- `--out` names a folder when it ends with `/`, is a folder already, or has no ending such as `.pdf`. Otherwise it
  names the file. In a folder of their own, results are called like their files.
- A job that makes several files gives one ZIP. With `--each` every file is saved on its own, and so are the extra ones,
  such as the text that `ocr-pdf` finds.
- `photo.png` and `photo.jpg` in one run become `photo.png.webp` and `photo.jpg.webp`.
- Nothing is replaced unless you say `--overwrite`. Even then no result takes the place of a file that the command reads,
  unless `--out` names just that file.
- `photo-compress-image.jpg` beside `photo.jpg` counts as the result of an earlier run, so `*.jpg` does not send it again.
  To work on such a file, let the results go into another folder.

## Stop and go on

Run the same command again and it goes on where it stopped, whether you pressed Ctrl-C, the machine went down or the
network did. Results that are here are not made again, and a job that had started is picked up. Nothing is paid twice.

The same work means the same bytes, file name, tool, options and key or sign-in; the folder does not matter. A job that
had started is known for as long as its files are kept (24 hours), and a result that is still in its place for 90 days.
After `novitora logout` the command no longer knows what it did before.

- When a file or an option has changed, that is new work. Its old result is in the way, so add `--overwrite`. What has
  not changed is still not paid again, so a script can run the same command every night. Give `--out` a folder of its
  own there: a pattern such as `"*"` also finds the old results beside the files, and cannot tell all of them apart.
- `--again` does the same work once more, and it costs again, also after a stop.
- What stands behind a link can change. While its result is here nothing is sent for it. With `--overwrite`, or when the
  result is gone, the link is read anew, and that costs again.

## A folder of thousands of files

```sh
novitora convert archive --to pdf --out pdf --dry-run          # what it would cost, and where each result would go
novitora convert archive --to pdf --out pdf --record run.jsonl --max-credits 6000
```

Before the first upload it says what is to come, and then how far it is. It asks nothing, so it runs in a script too:

```text
novitora: 4,812 files, 9.3 GB. At least 9,624 credits. You have 20,000. This key may spend 12,000 more this month.
1,203 done   3 failed   8 running   about 25 minutes left
```

- **The price** is the least it can cost, because a long job costs more than a short one. It counts only what starts a
  new job. `--dry-run` stops after this line and sends no file.
- **`--max-credits 6000`** is the most that this run may spend. When the rest is too little for the next file, it lets
  the files that are under way end, saves them, and stops with exit code 3. The same command goes on from there, and may
  spend as much again.
- **`--record run.jsonl`** writes a line for each file as soon as it is done: the file and its checksum, the tool, the
  result, the job, the credits, or why it failed. The same command reads it first and leaves alone what is done, also
  when you have moved the results away, use another key, or come back after months. What failed is tried again. The file
  holds no key, no link that you gave and no option, but it does hold the names of your files, and what a tool such as
  `file-info` found in them. One run at a time can use it.
- **`--exclude "drafts/**"`** keeps files out; repeat it for more. A name without a `/`, such as `drafts` or `"*.tmp"`,
  counts in every folder. Capital letters make no difference to it. They do to a pattern: `"*.docx"` does not find
  `SCAN.DOCX`, and the command tells you so.
- **What passes by itself is waited out:** a limit that is over at a certain time, and a network that is away for some
  minutes. It says until when. `--max-wait` sets an end to that too. A wrong key or an empty account stops it at once,
  and so do a limit and a network that is away when there is only one file.

### A folder that fills up

```sh
novitora convert inbox --to pdf --out done --watch
```

`--watch` converts what is in the folder, and then what comes, until you press Ctrl-C. It takes a file ten seconds after
it has stopped growing, and again after it has changed: then `--overwrite` lets the new result replace the old one. An
empty file waits until something is in it. The results need a folder of their own. When the network is away, even for a
night, it goes on as soon as it is back. Add `--record`, so that the next start knows what is done.

## Long jobs

```sh
novitora convert talk.mov --to mp4 --max-wait 60    # waits a minute at most; the job goes on
novitora convert talk.mov --to mp4 --no-wait        # prints the id of the job
novitora jobs list --status running
```

`novitora jobs wait <id>` waits for a job and saves its result, with `--out` where you want it. There are also
`jobs get`, `jobs cancel` and `jobs delete`, which deletes a job's files now and not after 24 hours. `novitora account`
shows your credits and limits.

## Webhooks on your own computer

A webhook needs an address on the internet, and the program that you are writing has none. `listen` brings the events to it,
without a tunnel:

```sh
novitora listen --to localhost:3000/novitora
```

```text
Uses the key "Laptop" (test, a key of the team, with the right "read"). It sees every test job of the team, whoever started it. It sees no live jobs.
Secret for this computer: whsec_…   (set it as NOVITORA_WEBHOOK_SECRET)
Waits for events and hands them to http://localhost:3000/novitora. Ctrl-C ends it.
16:02:11  job.succeeded   job_8ZkQ2v  200 in 41 ms
16:02:40  job.failed      job_9AbR7c  500 in 12 ms   your server says: invoice is undefined   Novitora would try again after 5 s
```

It asks the API every two seconds which jobs have ended, and hands each one to your program as the API would: the same
event, the same headers, signed the same way. So the code that checks the signature needs no exception. The secret is made
once for your computer and stays the same, so it can stand in the `.env` of your project. It is not the secret of a real
webhook. Your jobs need no `webhook_url` for this.

- The first line says which jobs your key sees. If your program uses another key, give `listen` that one.
- After a break in the network it goes on where it was. `--since 1h` also hands over what ended before it began.
- `--events job.failed` leaves the others out. A batch is one event, `batch.finished`, and its jobs have none of their own.
- It tries once, and says when Novitora would try again.
- An event holds links that open without a key. So `listen` calls only this computer and its own network, and it follows no
  redirect.
- It signs with the secret alone, not with [our public keys](https://novitora.com/docs/api/webhooks#signature).

`trigger` sends a sample, without a job and without a key. It goes where the last `listen` went, or to `--to`:

```sh
novitora trigger job.succeeded
novitora trigger job.failed --code password_required
novitora trigger job.succeeded --late               # a day late: its files are deleted, so there is no link
novitora trigger job.succeeded --twice              # the same event two times: count it once
novitora trigger job.succeeded --wrong-signature    # your program has to refuse this one
```

Its exit code is 0 when your program did the right thing: took the event, or refused the wrong one.

## In a script

Paths go to the standard output, one on each line, and everything else to the standard error. With `--json` you get one
list instead, with an entry for each job:

```json
[
  {
    "inputs": ["/home/ada/report.docx"],
    "job_id": "job_7Kq2",
    "status": "succeeded",
    "outputs": ["/home/ada/report.pdf"],
    "data": null,
    "credits": 2,
    "warnings": [],
    "input_bytes": 48213,
    "output_bytes": 91874,
    "from_record": false,
    "error": null
  }
]
```

Put `--` before names that you did not write yourself: `novitora convert --to pdf -- "$name"`. Behind it nothing is
read as a flag. Such a name is still whatever it says, a file of this machine, a link or the id of a job. So never let
a stranger choose it, nor the options.

When a job failed, `error` has a `code` and a `message`. `data` holds what a tool such as `file-info` found.
`input_bytes` and `output_bytes` are the sizes of its files and of its results, or null when there is none or nobody knows.
A wrong command answers in JSON too. The form of every answer is written down as a JSON Schema, in the file
[`output.schema.json`](output.schema.json) of the package. We try to only add to it, and
[this page](https://novitora.com/docs/api/stability) says how early you hear of anything else.

`from_record` is true when the file of `--record` says that it is done, so nothing was sent; `outputs` then names only
the results that are still there.

| Exit code | Meaning                                                                |
| --------- | ---------------------------------------------------------------------- |
| 0         | Everything is done                                                     |
| 1         | A file failed; the others went on                                      |
| 2         | The command is wrong, such as a missing `--to`. Nothing was sent       |
| 3         | The key, the credits or a limit. The files that were left are not sent |
| 4         | Not ready within `--max-wait`; the job goes on                         |
| 130       | Stopped with Ctrl-C                                                    |

In GitHub Actions, use the [Novitora action](https://github.com/novitora/novitora-convert-action), which runs this
command. Anywhere else, such as GitLab, keep the key in a masked variable:

```yaml
convert:
  image: node:24
  script:
    - npx --yes novitora@1 convert "docs/*.docx" --to pdf --out public/pdf
  artifacts:
    paths: [public/pdf]
```

The command uses `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` and the certificates of the system. `NOVITORA_BASE_URL` names
another address of the API. One with `http://` sends the key and the files unencrypted: that is for a test, or for your
own network.

## When something does not work

```sh
novitora doctor
```

It looks at the version, the key or sign-in, the credits, the proxy, the clock, the network and the folder, and says
what to do about what is wrong. It shows no whole key, no link and no file name, so you can paste it into a mail to us.
It names a newer version, and nothing is ever installed by itself.

`NOVITORA_LOG=debug` in front of any command shows each request as it happens, with its time, its status and every try, on
the standard error output. It has no key, no link and no file name either.

## The Tab key

It completes commands, tools, options and formats. Put the line for your shell into its start file:

| Shell      | Line                                                                |
| ---------- | ------------------------------------------------------------------- |
| bash       | `source <(novitora completion bash)`                                |
| zsh        | `source <(novitora completion zsh)`, behind `compinit`              |
| fish       | `novitora completion fish \| source`                                |
| PowerShell | `novitora completion powershell \| Out-String \| Invoke-Expression` |

With the bash of macOS use `eval "$(novitora completion bash)"`. The names come from the API and are kept for a day.

## What a request tells us

The command calls Novitora only while it works for you. With a request it says:

- **Who asks:** the command, the library in it and their versions, the version of Node.js, the system and the processor,
  as in `User-Agent: novitora-cli/1.7.0 novitora-node/1.9.0 (Node.js/24.4.0; linux x64)`, and from the second try on
  which one it is, in `Novitora-Attempt`.
- **How the calls before it ended, in the same run:** for a start, an upload, a wait or a download, and for any other
  call without an answer, whether it went well, was refused, ran out of time, broke off, came damaged or was stopped,
  after how many milliseconds, and the id of our answer. It stands in one header:
  `Novitora-Last-Call: start;end=ok;ms=412;id=req_5tK2vN8qLwYb, download;end=broken;ms=5310`.

So we see when a version fails for its users, also where the request did not reach us. No file name, address, text or
key is in it. It goes to the API alone, not to the addresses of uploads and results. `NOVITORA_TELEMETRY=0` switches the
second part off.

## All flags of `run` and `convert`

| Flag                               |                                                                     |
| ---------------------------------- | ------------------------------------------------------------------- |
| `-t, --to <format>`                | The format to make                                                  |
| `-f, --from <format>`              | The format of the files, when their names do not say it             |
| `-O, --option <name=value>`        | An option of the tool; repeat it for more                           |
| `-E, --option-env <name=VARIABLE>` | An option from an environment variable                              |
| `--options <json>`                 | Options as a JSON object; `-` reads it from the standard input      |
| `-F, --file <field=path>`          | A file for another field of the tool, such as `subtitles=film.srt`  |
| `-o, --out <path>`                 | A folder for the results, or the file when there is one; `-` a pipe |
| `--each`                           | Save every file of a job on its own                                 |
| `--together`                       | One job with all the files                                          |
| `--overwrite`                      | Replace files that exist                                            |
| `--again`                          | Do the same work once more                                          |
| `--json`                           | Print one JSON list                                                 |
| `--no-wait`                        | Only start the jobs, and print their ids                            |
| `--max-wait <seconds>`             | Stop waiting for a job, or for a limit to pass, after this long     |
| `-c, --concurrency <number>`       | Files at the same time (8)                                          |
| `--exclude <pattern>`              | Leave these files out; repeat it for more                           |
| `--dry-run`                        | Show the least cost and the names of the results; start nothing     |
| `--max-credits <number>`           | Stop before this run spends more                                    |
| `--record <file>`                  | Write down what is done, and leave it alone next time               |
| `--watch`                          | Keep looking at the folder, and convert what is new                 |

## Where it runs

<!-- places -->

Tested as it is published, with Node.js 22.21, 24 and 26 on Linux, macOS and Windows, and 24 and 26 on Alpine Linux.

<!-- /places -->

## Related

The command is built on the Node.js library, [`@novitora/sdk`](https://www.npmjs.com/package/@novitora/sdk). There is
also a [Python library](https://pypi.org/project/novitora/).

Questions and bugs, best with what `novitora doctor` says: [GitHub issues](https://github.com/novitora/novitora-cli/issues) or the
[help page](https://novitora.com/docs/api/help). Security reports: see [SECURITY.md](SECURITY.md).

How we test, release and support our packages: [how we test](https://novitora.com/docs/api/how-we-test).

## License

[MIT](LICENSE) — see [NOTICE](NOTICE) for ownership and licence boundary details.

Official Novitora client by Uptraff Ltd (MIT-licensed client software and documentation; Novitora API, service, and brand remain proprietary to Uptraff Ltd - https://novitora.com/terms).

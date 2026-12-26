# novitora

> [!IMPORTANT]
> The beta preview of the Novitora API has ended. Calls answer 404 until the new version of the API opens, and that
> version will need a new API key. We are preparing a release of this command-line tool for it. The
> [API changelog](https://novitora.com/docs/api/changelog) says what has ended.

[![npm](https://img.shields.io/npm/v/novitora)](https://www.npmjs.com/package/novitora)

Convert files from the command line with the [Novitora API](https://novitora.com/docs/api): documents, images, audio,
video, ebooks and more.

```sh
export NOVITORA_API_KEY=ak_...
npx novitora convert report.docx --to pdf
```

## Install

Run it with `npx novitora`, or install it once:

```sh
npm install --global novitora
```

It needs Node.js 22.12 or later. Create an API key on your
[Novitora API keys page](https://novitora.com/account/api-keys) and set it as `NOVITORA_API_KEY`.

## Convert

```sh
novitora convert photo.png --to webp                      # writes photo.webp next to photo.png
novitora convert "docs/*.docx" --to pdf --out build/pdf   # a folder of PDFs
novitora convert talk.mp4 --to mp3 --out talk.mp3         # one file, an exact name
novitora convert scan --from heic --to jpg                # a name with no extension
novitora convert --url https://example.com/a.doc --to pdf # the API fetches the file
```

Each converted file's path is printed on its own line, so the output can feed other commands. Quote glob patterns so
the CLI expands them the same way on every system. With `--url` the file never passes through your machine: the API
fetches it, and the result is saved under the name the API gives it, in `--out` or the current folder. Pass `--from`
when the address does not end in an extension.

| Flag                       |                                                                       |
| -------------------------- | --------------------------------------------------------------------- |
| `-t, --to <format>`        | The format to convert to                                              |
| `-f, --from <format>`      | The source format, when a name has no extension                       |
| `-u, --url <address>`      | Convert the file at this https address; repeat it for several         |
| `-o, --out <path>`         | An output folder, or the output file when converting one file         |
| `-O, --option <key=value>` | A conversion option; repeat it for several                            |
| `--overwrite`              | Replace output files that already exist; without it such a file fails |
| `--json`                   | Print a JSON report instead of paths                                  |
| `-c, --concurrency <n>`    | Files converted at once (default 2)                                   |
| `--max-wait <seconds>`     | How long to wait for one long conversion (default 1800)               |
| `--no-wait`                | Return when the API answers; a long conversion prints its job id      |

### Options

Some conversions take options, such as a width for images or a bitrate for audio. List them:

```sh
novitora formats --from png
```

```text
png -> webp  (options: compressionLevel, resizeWidth, resizeHeight, stripMetadata, autoOrient)
...
```

and pass them with `--option`:

```sh
novitora convert photo.png --to webp --option resizeWidth=1200 --option stripMetadata=true
```

`formats` needs no API key; add `--json` for the full list.

### Long conversions

`convert` waits for the result even when a conversion takes longer than one HTTP request. With `--no-wait` a
conversion that is still running prints its job id instead; pick it up later:

```sh
novitora jobs get <fileId>           # the job's status as JSON
novitora jobs wait <fileId> -o out/  # wait and save the result
novitora jobs delete-files <fileId>  # delete the stored input and result now
```

### Signed URLs

A signed URL runs one kind of conversion without an API key until it expires, for a script or machine that should not
hold your key:

```sh
url=$(novitora sign --from png --to webp --expires-in 600)
novitora convert photo.png --signed-url "$url"
```

## Exit codes

| Code | Meaning                                                            |
| ---- | ------------------------------------------------------------------ |
| 0    | Every file converted                                               |
| 1    | A file or request failed; the reason and request id go to stderr   |
| 2    | The command line was wrong, such as a missing `--to` or no API key |

## In CI

The [Novitora Convert action](https://github.com/novitora/novitora-convert-action) runs this CLI in GitHub Actions.
Anywhere else, such as GitLab CI, call it directly with the key in a masked variable:

```yaml
convert:
  image: node:24
  script:
    - npx --yes novitora@1 convert "docs/*.docx" --to pdf --out public/pdf
  artifacts:
    paths: [public/pdf]
```

## Related

The CLI is built on the Node.js library, [`@novitora/sdk`](https://www.npmjs.com/package/@novitora/sdk). There is also
a [Python library](https://pypi.org/project/novitora/).

## Support

Questions and bugs: [GitHub issues](https://github.com/novitora/novitora-cli/issues) or the [help page](https://novitora.com/docs/api/help).
Security reports: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) — see [NOTICE](NOTICE) for ownership and licence boundary details.

Official Novitora client by Uptraff Ltd (MIT-licensed client software and documentation; Novitora API, service, and brand remain proprietary to Uptraff Ltd - https://novitora.com/terms).

# AGENTS.md

`novitora` on npm: the command-line tool for the Novitora file conversion API (`npx novitora convert sample.png --to
webp`). Built on `@novitora/sdk`, with commander for the command line and tinyglobby for patterns.

## Commands

- `npm ci --ignore-scripts`, then `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `npm run pack:check`.
- `npm run test:live` builds and runs real conversions on that key's account against production with
  `NOVITORA_API_KEY`; run it only when asked.

## Rules

- Every API call goes through `@novitora/sdk`; the CLI never calls `fetch` itself.
- Exit codes are a contract: 0 every file converted, 1 a file or request failed, 2 the command line was wrong.
- Paths go to stdout, one per line; messages, warnings and errors go to stderr, so the output can be piped.
- Never overwrite a file without `--overwrite`, and never let two inputs write the same output.
- `npm-shrinkwrap.json` pins the whole dependency tree for everyone who installs or runs the CLI; update it with
  `npm install` and commit it with the change. It is first made with `npm install`, then `npm shrinkwrap`, which
  needs `@novitora/sdk` on npm, so the first push of this repository waits for the SDK's first release;
  `npm run pack:check` and CI fail without it.
- The repository's version stays `0.0.0-development`; `scripts/set-version.mjs` sets the real one at release.
- Conventional Commits; a `feat` or `fix` on `main` releases (`.releaserc.json`, `.github/workflows/release.yml`).
  `novitora/novitora-convert-action` pins an exact CLI version: bump its `cli-version` after a release.
- No API keys or tokens in the repository, tests or logs.

## Layout

`src/` the CLI (`program.ts` the commands, `cli.ts` the binary), `scripts/` build and release helpers, `test/` tests
with a fake `fetch`, `test/live/` production checks, `.release/` pinned release
tooling.

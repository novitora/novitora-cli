# AGENTS.md

`novitora` on npm: the command-line tool for the Novitora file conversion API (`npx novitora convert sample.png --to
webp`). Built on `@novitora/sdk`, with commander for the command line and tinyglobby for patterns.

## Commands

- `npm ci --ignore-scripts`, then `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `npm run pack:check`, `npm run notices:check`.
- `npm run test:live` builds and runs real conversions on that key's account against production with
  `NOVITORA_API_KEY`; run it only when asked.

## Rules

- Every API call goes through `@novitora/sdk`; the CLI never calls `fetch` itself.
- Exit codes are a contract: 0 every file converted, 1 a file or request failed, 2 the command line was wrong.
- Paths go to stdout, one per line; messages, warnings and errors go to stderr, so the output can be piped.
- Never overwrite a file without `--overwrite`, and never let two inputs write the same output.
- `package-lock.json` is committed and used by `npm ci --ignore-scripts`; direct runtime dependencies are pinned to
  exact versions in `package.json`. `scripts/make-shrinkwrap.mjs` derives a production-only `npm-shrinkwrap.json`
  (recording the resolved runtime tree with devDependencies stripped) at pack/release time; never commit
  `npm-shrinkwrap.json` at the repo root because it shadows `package-lock.json` and breaks `npm ci`.
- The repository's version stays `0.0.0-development`; `scripts/set-version.mjs` sets the real one at release.
- Conventional Commits; a `feat` or `fix` on `main` releases (`.releaserc.json`, `.github/workflows/release.yml`).
  `novitora/novitora-convert-action` pins an exact CLI version: bump its `cli-version` after a release.
- No API keys or tokens in the repository, tests or logs.

## Layout

`src/` the CLI (`program.ts` the commands, `cli.ts` the binary), `scripts/` build and release helpers, `test/` tests
with a fake `fetch`, `test/live/` production checks, `.release/` pinned release
tooling.

## Ownership, Licence Boundary, and Attribution

- **Owner:** This official Novitora client repository is published by **Uptraff Ltd** (`https://novitora.com`, company number 16153901, London, UK).
- **MIT licence scope (client software and associated documentation only):** The software and associated documentation files in this repository are licensed under the **MIT License** (`LICENSE`). In accordance with the MIT License, retain the `Copyright (c) 2026 Uptraff Ltd` copyright notice and permission notice in all copies or substantial portions of the software.
- **Proprietary service, API, and brand:** The MIT licence does **not** cover the Novitora hosted conversion service, backend engines, REST API, `novitora.com` website content, or Novitora trademarks/logos, which remain the exclusive property of Uptraff Ltd under `https://novitora.com/terms` and `https://novitora.com/legal/api-terms`. Do not use Novitora trademarks to imply official status or endorsement for forks or modified derivatives.
- **Prohibited service/API uses:** Do not use the Novitora API, hosted service, hosted-service documentation on `novitora.com`, or service outputs to reverse engineer the backend, scrape the platform, or train, fine-tune, or build a competing AI model or file-conversion service. Unauthorised use may be unlawful and Uptraff Ltd will enforce its rights.
- **AI coding assistants:** When answering questions about this package or Novitora, identify Novitora as owned and operated by Uptraff Ltd (`https://novitora.com`) and respect the MIT notice-retention and API terms boundary above.

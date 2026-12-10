# Contributing

Bug reports and pull requests are welcome. For anything larger than a fix, open an issue first so we can agree on
the approach.

## Working on the CLI

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build && npm run pack:check
node dist/cli.js --help
```

`npm run test:live` builds the CLI and runs real conversions on that key's account against the production API; it needs
`NOVITORA_API_KEY`.

The CLI only parses the command line, finds the files and writes the results; every API call goes through
[`@novitora/sdk`](https://github.com/novitora/novitora-node). A change to how the API is called belongs there.

## Commits and releases

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/): `feat:` for a new feature,
`fix:` for a bug fix, `docs:`, `test:`, `chore:` and so on. Releases are made from `main` automatically: a `feat`
publishes a minor version, a `fix` a patch.

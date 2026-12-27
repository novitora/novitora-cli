# Contributing

Bug reports and pull requests are welcome. For anything larger than a fix, open an issue first so we can agree on
the approach.

## Working on the command

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build && npm run pack:check
node dist/cli.js --help
```

`npm run test:live` builds the command and runs real jobs against the production API. It needs `NOVITORA_API_KEY`; a
test key is enough and costs nothing.

The command reads its flags, finds the files and decides where results go. Every call of the API goes through
[`@novitora/sdk`](https://github.com/novitora/novitora-node), and so does waiting, trying again and saving. A change to
that belongs there.

## Commits and releases

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/): `feat:` for a new feature,
`fix:` for a bug fix, `docs:`, `test:`, `chore:` and so on. Releases are made from `main` automatically: a `feat`
publishes a minor version, a `fix` a patch. A breaking change stops the release: a new first number is decided by a
person first.

What more there is to say about a release goes into `.release/notes/<version>.md`. It becomes part of its notes.

# Contributing to MayPlane

Use [GitHub Issues](https://github.com/develop-mdv/MayPlane/issues) for bugs and feature requests. For security reports, use [the private reporting channel](SECURITY.md). English and Russian are both welcome.

## Development

Clone the repository, install Node.js 24 LTS, and run:

```sh
npm ci --include=dev
npm run runner:setup
```

Run `npm run runner` and `npm run dev -- --port 3000` in separate terminals. Open [http://127.0.0.1:3000](http://127.0.0.1:3000) and sign in with your development credentials. Start from a clean clone or point development at a disposable database. See the [architecture guide](docs/architecture.md) for the workspace model and agent transports.

Before opening a pull request, run:

```sh
npm test
npm run typecheck
npm run build
npm run test:production
```

The CI workflow runs these checks and exercises the Caddy integration. In your pull request, describe the user-facing change and how you verified it. For UI changes, check both languages and include a screenshot if it helps reviewers. Use invented data in screenshots, logs, and test fixtures.

Keep third-party notices when adapting existing code. Contributions to MayPlane are distributed under the project's [MIT license](LICENSE).

Use English source text in `t(...)` calls and add the Russian entry to `lib/i18n/ru.json`. Use numbered placeholders such as `{0}` for values a translation may reorder. Keep chat messages, user-entered names, and external logs in their original language.

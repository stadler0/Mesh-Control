# Contributing to Mesh Control

Thanks for your interest! Bug reports, ideas, translations and pull requests are welcome.
Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Before you start

- **Bugs and ideas:** open an [issue](https://github.com/stadler0/Mesh-Control/issues/new/choose) first, so we can agree
  on the approach before you spend time on code.
- **Security problems:** do not open a public issue. See [SECURITY.md](SECURITY.md).
- **Questions:** use an issue with the "Question" template.

## License of contributions

Mesh Control is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE). By submitting a contribution you
agree that it is licensed under the same terms, and that the maintainer may also offer it under other license terms
(for example a separate commercial license). If you do not agree, please do not submit code.

Do not copy code from projects with incompatible licenses. The Meshtastic protobufs (GPL-3.0) are intentionally **not**
part of this repository; they are downloaded at build time (`app/tools/fetch-protos.sh`).

## Development setup

Requirements: Node.js ≥ 20, PostgreSQL ≥ 14 (database created with UTF-8 encoding), `bash` and `curl` for the tests.

```bash
cd app
npm install
npm run protos            # downloads the Meshtastic protobufs and generates app/mesh.json
DATABASE_URL=postgres://user:pass@localhost:5432/meshcontrol node server.js
```

Without a real node you can use the simulated node from the tests:

```bash
NODE_PATH=app/node_modules MOCK_PORT=14403 MOCK_HTTP_PORT=18081 node test/mock-node.js
```

Then add a connection to `127.0.0.1`, port `14403` in the web UI.

## Tests

Run the full suite against an **empty test database** (never your real one):

```bash
DATABASE_URL=postgres://user:pass@localhost:5432/meshcontrol_test bash test/run.sh
```

It runs the settings tests and the panel integration tests against the simulated node. All tests must pass; the same
suite runs on GitHub Actions for every push and pull request. If you change behaviour, add or adjust tests in `test/`.

## Code style

- Plain Node.js (CommonJS) and vanilla JavaScript in the browser; no build step, no frameworks. Keep dependencies minimal.
- Build DOM with the existing helpers (`h()`, `fill()`); never put radio or user data into `innerHTML`.
- Never show or store node secrets (channel keys, WiFi passwords, private keys).
- Settings that can cut a node off must keep their risk level (`tier`) and confirmation.
- Comments in the existing code are German; new comments may be English or German.

## Translations

The UI source text is German. English comes from `app/web/i18n-en.js`, a dictionary that maps the exact German text
to English (`{0}`, `{1}` … are placeholders). If you add or change a visible German text, add the English entry too.
Content from the mesh (messages, names) must stay untranslated: put it into an element with `translate="no"`.

New languages are welcome: copy `i18n-en.js`, translate the values and wire the language into the language selector.

## Pull requests

- One topic per pull request; keep it small enough to review.
- Describe what changed and how you tested it (the template asks for this).
- Make sure `bash test/run.sh` passes and no secrets or personal data (IP addresses, node names, keys) are in the diff.

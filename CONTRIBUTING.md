# Contributing

Sci-Agent is a model-agnostic scientific research and coding agent for the
terminal: a tool-driven agent loop with hypothesis tracking, evidence-linked
claims, scientific computation, literature retrieval, independent numerical
replay and persistent research records. The gates below are the ones CI
enforces on every push and every pull request.

By participating, you agree to follow the
[Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities through the private
route in [SECURITY.md](SECURITY.md), not in a public issue or pull request.

## Development setup

Node.js 20 or newer is required (`package.json` sets `engines.node` to `>=20`),
and CI runs Node 22 and Node 24. From a source checkout:

```bash
git clone https://github.com/Furox-Art/Sci-Agent.git
cd Sci-Agent
npm ci
npm run cli -- --provider-menu
```

`npm ci` installs the root dependencies and both npm workspaces declared in
`package.json`: `packages/core` (`@sci/core`) and `packages/cli` (`@sci/cli`).
The published command is `sci-agent`, which `package.json` maps to
`packages/cli/bin/sci-agent.js`; `npm run cli` runs that same file from a
checkout. `npm install -g sci-agent` installs the released package instead.

The repository layout:

```
sci-agent/
├── packages/
│   ├── core/        # Provider adapters, tools, approval policy, research state and agent loop
│   └── cli/         # Terminal interface and local account/runtime selection
├── scripts/         # Strict test gate, CI sandbox setup, setup and package build scripts
├── .github/         # CI workflows (test, CodeQL, publish) and Dependabot
├── test/            # Automated Node.js regression tests
├── examples/        # Sample CSV datasets
└── docs/            # Assets and the public-release checklist
```

## Run the test suite

`npm test` is the only test command, and it is a strict gate:

```bash
npm test
```

It runs `node scripts/test-strict.mjs`, which executes
`node --test --test-reporter=tap --experimental-test-coverage test/**/*.test.js`
with `SCI_AGENT_REQUIRE_SANDBOX_TESTS=1`, then fails the run when any of the
following holds:

- the Node test process exits non-zero;
- no tests were discovered;
- passed tests do not equal discovered tests;
- any test failed, was cancelled, was skipped or is a TODO;
- the coverage table is missing from the TAP output;
- any `.js` file under `packages/*/src` or `packages/*/bin` is missing from the
  coverage table or is not at 100.00% line coverage.

Missing dependencies or unavailable isolation cannot produce a passing test run.

The full regression suite needs Linux with working Bubblewrap and Python 3.12.
Install Bubblewrap and `util-linux` with the system package manager, then point
`SCI_AGENT_PYTHON` at a Python 3.12 environment holding the pinned test
dependencies:

```bash
python3.12 -m venv .venv-test
.venv-test/bin/python -m pip install -r requirements-test.txt
.venv-test/bin/python -m pip check
export SCI_AGENT_PYTHON="$PWD/.venv-test/bin/python"
npm ci
npm test
npm audit --omit=dev
```

There is no lint, formatter or type-check gate in this repository: no ESLint,
Prettier, Biome or TypeScript configuration exists, and no workflow runs one.

## What CI enforces

| Gate | Workflow | Requirement |
| --- | --- | --- |
| `test (22)` and `test (24)` | `.github/workflows/test.yml` | On `ubuntu-24.04` with Node 22 and Node 24 and Python 3.12: `bash scripts/ci-sandbox.sh` installs Bubblewrap and `util-linux`, `pip install -r requirements-test.txt` and `pip check` must pass, `npm ci --no-audit --no-fund` must pass, `npm test` must pass with `SCI_AGENT_REQUIRE_SANDBOX_TESTS=1`, and `npm audit --omit=dev --audit-level=high` must pass. |
| `Analyze (javascript)` | `.github/workflows/codeql.yml` | CodeQL analysis of the JavaScript sources on every push and pull request. |
| `Label the issue for a human pull request` | `.github/workflows/help-wanted-label.yml` | Every newly opened issue is labelled `help wanted` and `good first issue`. |
| `version`, `tests` and `publish` | `.github/workflows/publish-npm.yml` | On a published GitHub Release only: the tag must equal the `package.json` version and the package name must be `sci-agent`, publication is skipped when that version already exists on the npm registry, the reusable `tests` workflow must pass, the tarball built by `node scripts/build-packages.mjs` must install and report `Sci-Agent v<version>`, and publication uses npm OIDC trusted publishing with provenance. |

`main` is covered by two active rulesets. `main quality gates` requires a pull
request and the status checks `test (22)`, `test (24)` and `Analyze (javascript)`
with strict (up-to-date) required checks. `main: no force-push or delete (no
bypass)` blocks force-pushes and deletion of the branch.

## What a good change preserves

1. **The coverage floor stays at 100.00%.** New behaviour needs tests in `test/`,
   and every `.js` file under `packages/*/src` and `packages/*/bin` must remain
   at 100.00% line coverage.
2. **The suite never skips.** A test that is skipped, cancelled or left as a
   TODO fails the gate, so opt-in behaviour is driven by an environment variable
   rather than by a skip.
3. **`npm audit --omit=dev --audit-level=high` stays clean.**
4. **Documented behaviour is real behaviour.** If you change a command, flag,
   tool, output field or configuration key, update `README.md` in the same
   change.
5. **Release identity stays consistent.** A release tag is `v<version>` and must
   equal the `package.json` version; the publish workflow rejects a mismatch.

## Opening a pull request

New issues are labelled `help wanted` and `good first issue` automatically, and
no bot opens pull requests here — Dependabot is configured with
`open-pull-requests-limit: 0` in `.github/dependabot.yml` — so a human pull
request is the expected way to land a change. Run `npm test` and
`npm audit --omit=dev --audit-level=high` locally first; a red gate is cheaper to
find before the push.

## Releasing

Publishing is triggered only by a published GitHub Release whose tag is
`v<version>`, for example `v0.10.11`. `.github/workflows/publish-npm.yml`
verifies that the tag matches the `package.json` version and that the package is
named `sci-agent`, skips publication when that version already exists on the npm
registry, runs the `tests` workflow, builds the tarball with
`node scripts/build-packages.mjs`, smoke-tests the locally built tarball and
publishes it with `npm publish --provenance --access public`. Prereleases are
published under the `next` dist-tag and everything else under `latest`. No npm
token is stored in the repository.

## Conduct and security

Behaviour expectations and the private reporting route are in
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Do not open a public issue for a
suspected vulnerability; use the private advisory route in
[SECURITY.md](SECURITY.md).

## Licence

Sci-Agent's original source is dual-licensed under MIT OR Apache-2.0
([LICENSE-MIT](LICENSE-MIT), [LICENSE-APACHE](LICENSE-APACHE)). By contributing
you agree that your contributions are licensed under the same terms.

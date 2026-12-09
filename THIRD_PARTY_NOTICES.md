# Third-party notices

Sci-Agent's original source is offered under MIT OR Apache-2.0 (see
LICENSE-MIT and LICENSE-APACHE). Third-party components retain their own
licenses, notices, and applicable terms; the repository's dual license does
not relicense them.

| Component | Version/source | License |
| --- | --- | --- |
| Vendored Lesson-gate Python core | Furox-Art/lesson-gate, d947fa8d6b71fe19f11b493d885cf65958a2d6a5 | MIT |
| jose | 6.2.18 | MIT |
| @agentclientprotocol/sdk | 2.12.0 | Apache-2.0 |
| @microsoft/copilot-sdk and platform packages (optional, manual install) | 2.0.3 | MIT (npm metadata; runtime/service terms also apply) |
| koffi and platform packages | 3.3.7 | MIT |
| lossless-json | 4.3.3 | MIT |
| vscode-jsonrpc | 10.0.0 | MIT |
| zod | 4.6.7 | MIT |

The Lesson-gate license and upstream provenance are preserved under
packages/core/src/science/vendor/lesson-gate/. Bundled npm dependency versions and
declared licenses above were checked against package-lock.json. The Copilot SDK
group (@microsoft/copilot-sdk, koffi, lossless-json, vscode-jsonrpc) is not part of
the default install or the lockfile — the SDK is installed manually (see CHANGELOG
0.10.10) — so those versions and licenses come from npm metadata for that manual
install. This is a
summary, not a replacement for the complete license texts, bundled notices
and third-party attributions supplied by those packages. Preserve those
notices when redistributing a bundled build. Source distribution does not
include node_modules.

Optional Python packages and downloaded skills are installed or fetched
separately; review their upstream licenses and provenance. Bubblewrap and
util-linux are system-installed utilities, not bundled by this repository.
Claude Code and Antigravity are installed by users independently, are not
redistributed here and remain subject to their publishers' licenses and terms.
Provider names identify compatibility only; no endorsement or partnership
is implied.

The historical desktop assets predate the CLI-only release. Rights and
provenance of historical artwork have not been independently established.
Confirm them before distributing that history.

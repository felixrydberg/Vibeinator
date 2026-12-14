# VIB-019 qualification

Windows packaging failures and the bounded evidence are recorded in [VIB-019-WINDOWS-FAILURES.md](VIB-019-WINDOWS-FAILURES.md).

Run dates: 2026-12-07–09 and 2026-12-13. Host: Windows, Node `v24.21.0`, Bun `1.4.4`. Commands used Bun 1.4.4 and disposable test state. No provider credentials, auth state, or global provider configuration was changed.

## Independent checks

| Boundary                                                                 | Command                                                                                                                             | Result                                                                                                                                                                            |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Real SQLite retained payload pruning/reopen and migration backup/restore | `bun run --cwd apps/server test src/persistence/Layers/NativeArchive.test.ts src/persistence/MigrationSchemaTooNewRecovery.test.ts` | PASS: 2 files, 30 tests; includes file-backed large payload retrieval after operational pruning/reopen, compressed backup verification, restore, and crash-stranded swap recovery |
| Migration lineage                                                        | `bun run migrations:check`                                                                                                          | PASS: 103 shared release tags, `v0.0.16..v1.1.0`                                                                                                                                  |
| Windows process/runtime boundary                                         | `bun run windows-runtime:check`                                                                                                     | PASS: 322 source files, 122 boundary files, 4 dependency patches, 7 manifests                                                                                                     |
| Desktop identity isolation                                               | `bun run --cwd apps/desktop test src/migrationBundleIdentity.test.ts src/desktopIdentity.test.ts`                                   | PASS: 1 file, 3 tests                                                                                                                                                             |

## Dependent lifecycle checks

Command: `bun run --cwd apps/server test integration/orchestrationEngine.integration.test.ts`

Result after `ae0126698` (`reactor.startProviderCommands`): 10 passed, 1 skipped. The harness uses the production retention classifier from PR #34; no classifier stub is used. The checkpoint assertion normalizes Windows CRLF restored by Git.

## Opt-in live qualification

The live scripts are opt-in and use disposable workspace/home directories. They do not copy credentials, modify provider configuration, or choose models outside the explicit script inputs.

| Script                          | Result                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `live-claude-qualification.ts`  | Harness now requires correlated completed/stopped terminal events, streamed marker content, and a resumed follow-up. No fresh live run is claimed here.                                                                                                                                                                                                |
| `liveCodexQualification.ts`     | Harness now uses approval-required sessions, independently checks every request, and requires correlated streamed markers plus an interrupted terminal. Approved shell/file operation remains **not qualified**: prior installed CLI variants returned exit `-1` with helper-related diagnostic text (a classification hint, not a proven root cause). |
| `live-handoff-qualification.ts` | Narrow manual-transfer harness now checks stored dispatch/model selection, correlated Codex and Claude terminal events/status, and streamed marker content. No cross-provider completion is claimed without a fresh live run.                                                                                                                          |

## Windows packaging

Command: `bun run dist:desktop:win`

The first bounded run stopped during Electron packaging. A follow-up on 8 December completed the cached JavaScript build in 3.35 seconds, dependency staging in 101.65 seconds, and reached native dependency preparation and Electron extraction. Electron packaging failed after 194.75 seconds while opening the staged `rookie_cookies.win32-x64-msvc.node` binary.

A read-only SHA-256 check of the installed source binary independently failed with the Windows message “Operation did not complete successfully because the file contains a virus or potentially unwanted software.” That attempt was blocked by host security. The explicitly approved VIB-020 Windows cookie-import exclusion subsequently cleared the blocker: on 9 December, issue-20 source `4b079a546` produced an unsigned 257,999,008-byte installer and passed extracted packaged runtime-dependency and desktop-startup checks in disposable state. Actual ASAR inspection found no entries for the excluded package and retained BetterWright. See [PR #42](https://github.com/felixrydberg/Vibeinator/pull/42). No installer was installed or published. The combined-feature run is recorded below.

## Release workflow limitation

`bun run release:smoke` is blocked because this branch does not contain `.github/workflows/release.yml`; no release workflow claim is made.

No credentials, auth state, or global provider configuration was changed during these checks. The original packaged-startup result above applies to the recorded issue-20 source.

## Combined Windows qualification on 13 December 2026

The local integration checkout included PRs #35 (`be3456244`), #38 (`a9bcc8443`), #39 (`8d7d8cc8b`), #40 (`a7d3c7bb4`), #37 (`dfdd7e76d`), #34 (`d8e5670d2`), #36 (`b999e358b`) and #42 (`29586963b`). A fresh merge simulation in this order reproduced Git tree `44b184a778f6e993e103f5f714f49dd5a034d8be`.

- Formatting, lint, typecheck, Windows runtime boundaries and migration lineage passed. The focused server runs passed 820 provider-command, goal and gateway tests, 242 ingestion, persistence, handoff and summary tests, and 10 orchestration integration tests with one skip. The earlier broad Windows suite still has unresolved failures.
- `bun run dist:desktop:win --keep-stage` produced an unsigned `Vibeinator-1.1.0-x64.exe` of 258,015,955 bytes with SHA-256 `511EBD5444F6C1A75C8B349C2059D01B21B465DFF383BA72197458CF2F36C7B2`. The staged ASAR contained 19,774 entries, no Windows cookie-reader package and one BetterWright package manifest.
- `node scripts/verify-packaged-desktop-startup.ts --assets-dir release --platform win --arch x64 --version 1.1.0 --timeout-ms 60000` passed both the runtime dependency and desktop startup checks after extraction into isolated state. No installation, signing or publication was performed.

These checks establish combined packaging and startup. Live approval, interruption, resume, lost-session recovery and provider switching still require qualification with the revised probes.

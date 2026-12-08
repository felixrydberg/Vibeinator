# VIB-019 qualification

Run date: 2026-12-07. Host: Windows, Node `v24.21.0`, Bun `1.4.4`. Commands used Bun 1.4.4 and disposable test state. No provider credentials, auth state, or model selection was changed.

## Independent checks

| Boundary                                                                 | Command                                                                                                                             | Result                                                                                                                                                                            |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Real SQLite retained payload pruning/reopen and migration backup/restore | `bun run --cwd apps/server test src/persistence/Layers/NativeArchive.test.ts src/persistence/MigrationSchemaTooNewRecovery.test.ts` | PASS: 2 files, 30 tests; includes file-backed large payload retrieval after operational pruning/reopen, compressed backup verification, restore, and crash-stranded swap recovery |
| Migration lineage                                                        | `bun run migrations:check`                                                                                                          | PASS: 103 shared release tags, `v0.0.16..v1.1.0`                                                                                                                                  |
| Windows process/runtime boundary                                         | `bun run windows-runtime:check`                                                                                                     | PASS: 322 source files, 122 boundary files, 4 dependency patches, 7 manifests                                                                                                     |
| Desktop identity isolation                                               | `bun run --cwd apps/desktop test src/migrationBundleIdentity.test.ts src/desktopIdentity.test.ts`                                   | PASS: 1 file, 3 tests                                                                                                                                                             |

## Dependent lifecycle checks

The original lifecycle measurement used a temporary no-op retention classifier to reach runtime receipt assertions. That temporary change is excluded from this branch. PR #34 supplies the production classifier with an offline decision engine.

Command: `bun run --cwd apps/server test integration/orchestrationEngine.integration.test.ts`

Result: the harness reaches the real orchestration engine, but runtime-receipt waits time out: 9 failed, 1 passed, 1 skipped. These are not claimed as provider lifecycle passes. The cases remain dependent on pending provider/orchestration changes from issues #12/#15/#16/#17/#18 and require follow-up before delivery.

## Windows packaging

Command: `bun run dist:desktop:win`

The first bounded run stopped during Electron packaging. A follow-up on 8 December completed the cached JavaScript build in 3.35 seconds, dependency staging in 101.65 seconds, and reached native dependency preparation and Electron extraction. Electron packaging failed after 194.75 seconds while opening the staged `rookie_cookies.win32-x64-msvc.node` binary.

A read-only SHA-256 check of the installed source binary independently failed with the Windows message “Operation did not complete successfully because the file contains a virus or potentially unwanted software.” Packaging remains blocked by host security. No installer or packaged startup pass is claimed.

## Release workflow limitation

`bun run release:smoke` is blocked because this branch does not contain `.github/workflows/release.yml`; no release workflow claim is made.

Live Codex approval/deny/interrupt/resume and cross-provider handoff qualification were not claimed. `CODEX_BINARY_PATH` was unset, and Claude OAuth was expired; no auth or model selection was changed.

The lifecycle measurements used a temporary classifier stub in the integration harness. PR #34 provides the production classifier with an offline decision engine. Repeat lifecycle qualification after that PR merges.

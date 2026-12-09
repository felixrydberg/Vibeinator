# VIB-020 Windows cookie-import cost

Windows browser-cookie import is disabled at the desktop IPC boundary and its control is hidden in the Windows UI. This visible removal was explicitly approved by the user. Existing saved-login profiles are untouched, and direct sign-in remains available. Other platform cookie import remains packaged and available. No migration or retained-history data changes.

The Windows installer excludes only the optional `rookie-cookies-win32-x64-msvc` package. Its native binary measured 6,007,296 bytes and Windows security rejected it during the preceding packaging attempt. No comparable startup/runtime performance or installer-size reduction is claimed.

## Verification on 9 December 2026

- Ten focused IPC and installer-pattern tests passed, including schema-valid Windows refusal requests. Formatting, lint, workspace typecheck and the Windows runtime guard passed.
- `bun run dist:desktop:win` succeeded from source commit `4b079a5465bec4cb3f4ffc257ca1930e3ac266df`, producing the unsigned `release/Vibeinator-1.1.0-x64.exe` (257,999,008 bytes). JavaScript build: 173.467 s; production dependency staging: 92.623 s; Electron packaging: 408.114 s. These stage times describe this run, not a before/after benchmark.
- Actual ASAR inspection found 19,774 entries, zero entries for the excluded Windows cookie-reader package, and the retained BetterWright package manifest.
- `node scripts/verify-packaged-desktop-startup.ts --assets-dir release --platform win --arch x64 --version 1.1.0 --timeout-ms 60000` passed both packaged runtime dependencies and desktop startup from extracted, disposable state. The installer was not installed or published.

This artifact qualifies the Windows exclusion on the issue-20 branch. The separate combined-branch run and remaining live-provider limits are tracked under VIB-019. Other-platform artifact execution was not repeated for this Windows-only change.

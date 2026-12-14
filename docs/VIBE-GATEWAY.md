# Vibe gateway facades

The authenticated agent gateway advertises four coarse, optional facades alongside
the native tools: `vibe.files`, `vibe.repo`, `vibe.history`, and `vibe.browser`.

Each facade accepts an explicit allowlisted `operation`. An omitted operation may
be selected from an intent only when the allowlist has one unambiguous match; an
ambiguous or unsupported request returns clarification before any service or
permission-sensitive work. An optional Clef selector can participate in intent
routing, but its result is allowlist-checked and explicit caller operations always
win. Native tools remain available and retain their existing schemas and gates.

Workspace paths are resolved through the existing project workspace and real-path
containment checks. Browser calls retain `browser:control`, active-turn, host, and
approval behavior. Facade results are serialized into the authenticated thread/project
NativeArchive before bounding, so large files, repository results, and browser
responses receive durable payload IDs and SHA-256 source versions retrievable through
the native history-source operation. Those three facades use a stricter UTF-8 byte
budget and report retrievable omissions rather than silently dropping output. History
calls continue to use the retained history search/source tools directly: their native
tools already bound the complete MCP result to the 12,000-character history budget
(including JSON escaping), so `vibe.history` does not archive or re-bound that result
a second time.

## Supported operations

- File reads use the workspace file service and reject truncated files beyond the 1,000,000-byte read limit. Directory listing and file reads must stay inside the caller workspace.
- Repository diffs support staged, unstaged, branch and working-tree scopes. A path filter applies only to working-tree diffs.
- Browser snapshot returns the retained tab list. It does not expose page contents. If capture fails after navigation, inspect the current tabs before retrying because the navigation may already have taken effect.
- The 12,000-byte budget for file, repository and browser results includes the source descriptor. The archived bytes retain the original value.

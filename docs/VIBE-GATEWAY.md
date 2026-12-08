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
approval behavior. Facade results are serialized into the authenticated
thread/project NativeArchive before bounding, so large files, repository results,
and browser responses receive durable payload IDs and SHA-256 source versions
retrievable through the native history-source operation. History calls continue to
use the retained history search/source tools directly. Facade responses use a
12,000-character default budget for the complete serialized MCP result (including
JSON escaping and retrieval metadata) and report retrievable omissions rather than
silently dropping output.

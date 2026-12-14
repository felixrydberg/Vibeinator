# Context panels

VIB-016 exposes separate project and chat summaries through the authenticated context-panel read. The server verifies project/thread ownership. Panels show revision timestamps, source IDs, pending work and durable maintenance failures. Hosts without maintenance records report the available revision and candidate state. The panels share the existing project scroll region and UI typography.

Each handoff disclosure reads its own immutable packet and archived provider input. Before dispatch it shows pending state. Recovery/start packets are excluded from switch lookups, and missing legacy records are shown as unavailable. The open disclosure refreshes until saved input is available. The switch-time preview is superseded by recorded input.

Focused Chromium tests cover pending-to-saved input, project/chat isolation and source display. Example screenshots are saved with the browser fixtures.

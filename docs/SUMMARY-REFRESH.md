# Summary refresh boundaries

VIB-015 refreshes project and chat knowledge independently before handoff and goal completion. Explicit boundary refresh bypasses the background five-turn cadence. Each refresh has a twenty-second limit. Cancelling a refresh releases its claim without a retry delay.

Handoff assembly reads committed revisions and source watermarks in one SQLite transaction. Each scope records its own refresh result. A failed rewrite retains the previous revision, pending candidates and a bounded recent-message excerpt with an explicit unsummarized-source count.

Completion refreshes both scopes before dispatch and records each outcome in the achievement history. The decider compares the observed goal text and start time before accepting completion. VIB-017 extends this to a durable objective revision token so same-text replacements are also protected without changing elapsed-time semantics.

A successful rewrite of a 100-candidate batch is still partial when more pending candidates remain. The maintenance cursor advances monotonically to the observed completed-turn watermark, while the revision's `continuationPending` flag keeps below-cadence draining eligible; handoff treats that refresh as fallback until the pending work is consumed. Its omission count unions distinct pending candidate source IDs, including sources older than the revision watermark, with uncovered chat events and captures, so a watermark alone never hides older unconsumed candidates.

SQLite tests exercise forced refresh, failure preservation and independent scopes. The production context loader has a real-database regression for fallback metadata and preservation of the latest request. Live provider switching and complete application recovery remain under VIB-001/019.

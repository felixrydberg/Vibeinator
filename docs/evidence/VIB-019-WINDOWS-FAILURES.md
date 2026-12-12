# Windows workspace test results

On 9 December 2026 the combined development checkout ran `bun run test --continue --concurrency=2` on Windows with Bun 1.4.4 and Node 24.21.0. The run started on local integration commit `db4612927` and finished in 1 h 21 min. It predates subsequent fixes, including changes to the web package after its tests had finished. It is not a qualification run of the final PR heads.

| Workspace  | Passed | Failed | Skipped |
| ---------- | -----: | -----: | ------: |
| Contracts  |    215 |      0 |       0 |
| Shared     |   1117 |      1 |      14 |
| Desktop    |   1304 |    210 |      18 |
| Scripts    |    302 |      6 |      25 |
| Web        |   5746 |      8 |       3 |
| Server CLI |   9165 |    277 |     103 |
| Total      |  17849 |    502 |     163 |

## What the comparisons establish

- The baseline checkout for [#34](https://github.com/felixrydberg/Vibeinator/pull/34) reproduced 157 desktop driver host failures involving socket permissions, two browser manager failures and six web locale failures. This leaves other desktop and web cases to account for separately.
- Four checkpoint cases also failed before the goal changes on the [#38 branch](https://github.com/felixrydberg/Vibeinator/pull/38). Two exceeded the second-capture deadline, one observed five captures instead of one, and one restored CRLF instead of LF. These comparisons cover four of the 38 failures in that suite.
- The recovery activity omission assertion also failed on the [#35 branch](https://github.com/felixrydberg/Vibeinator/pull/35). The activity reported 149 omitted messages. The test expected 67 omitted and 88 shortened. That discrepancy remains unresolved.

## Follow-up checks

- The web work log and compiler checks passed 225 tests after the handoff activity fixture and component defaults were corrected. Nine targeted Chromium checks also passed.
- A separate run of the provider command and ingestion suites on [#39](https://github.com/felixrydberg/Vibeinator/pull/39) at `5128c5283` passed 832 of 834 tests. The remaining failures were edit replay under the original two-second deadline and the recovery omission discrepancy. The independent edit replay test passed with the longer deadline in #34.
- The combined run also identified a gateway matcher failure for `synara_vibe.files` in [#40](https://github.com/felixrydberg/Vibeinator/pull/40). The targeted facade tests alone did not exercise this check.

The counts above are the original results. Focused reruns do not establish that the remaining failures are inherited or that the full suite passes.

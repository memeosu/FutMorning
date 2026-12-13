# Test strategy and first test plan

One page of decisions for a small project with one maintainer. Context, commands and the coverage
snapshot are in [`.agents/qa-project-context.md`](../.agents/qa-project-context.md).

## Strategy

**What has to hold.** Each person gets the matches that kicked off in their window, once, by the
end of it, and is told when something fails. Pictures that look slightly off matter less than a
missing, duplicated or misrouted message.

**Test levels.**

| Level | What | Tooling | Share |
|---|---|---|---|
| Unit and integration, offline | Parsing, windows, match finding, the ledger, rendering, every Worker route and command against fakes | pytest, `node --test` with SQLite D1 and fake `fetch` | Almost all tests |
| Contract, recorded data | Real FotMob/ESPN/YouTube responses saved in `tests/fixtures/`, read by both the bot and the Worker | The same suites | Refresh when a source changes |
| End to end | One real run on the staging bot | `football-report.yml` with `target: staging` and `dry_run` | By hand before risky releases |

No browser end-to-end tests: the product is Telegram messages and pictures, and the Mini App page
is already covered by `worker/test/miniapp.test.js`.

**Quality gates.**

- Every PR (exists today): ruff, pytest, ESLint, Worker tests, both bundles.
- Proposed: a coverage ratchet: CI fails if total line coverage of either part goes down.
- Before deploying the Worker or changing delivery: a staging run with `dry_run`.

**Rules for new tests.** Fake the network at the module boundary (the `patch` fixture,
`fakeFetch`); never call a live service from a test. A test for a detector, filter or parser covers
both a case that should pass and one that should not. A new test is checked by breaking the code it
covers once and seeing it fail.

## First test plan

Ordered by risk, then by how little is covered now.

| # | Area | Cases | Status |
|---|---|---|---|
| 1 | `futmorning/matches.py`: finding each morning's matches | Same match from both clubs built once; FotMob and ESPN listings merged within 30 min; matches further apart kept separate; two clubs at the same kickoff stay two matches; range ends included; ESPN down; FotMob down falls back to ESPN; next fixture; YouTube channels combined | **Done**: `tests/test_matches.py`, 10 tests, 4 of 4 planted bugs caught |
| 2 | Worker `/last` | Result from the followed club's side; button to the full card; still answers without match details; no team followed | **Done**: `worker/test/commands.test.js`, 3 tests, 3 of 3 planted bugs caught |
| 3 | `futmorning/cli.py`: a run of the bot | Who is due now; people without teams left out; a match kicked off before the window or not yet finished waits; a match everyone has is skipped, one missing its link or still expecting a video is not; digest only for two or more new results; one bad match doesn't stop the others; the owner is alerted with the token hidden; `--dry-run`, `--date`, `--match`, `--refresh-images` | **Done**: `tests/test_cli.py`, 21 tests, 19 of 19 planted bugs caught |
| 4 | Worker `settings.js` and `/next`, `/table`, `/follow`, `/timezone` | Change teams and window with buttons; text answers when the pictures are out of date (freeze `Date.now`) | To do |
| 5 | `video.py`, `net.py` | Shrinking decisions under 50 MB (ffmpeg call faked); retries and timeouts | To do |
| 6 | CI coverage ratchet | `coverage` for pytest, `--experimental-test-coverage` for Node; fail on a drop | To do (needs a decision) |

**Out of scope for now:** load (a handful of users), cross-browser (no web UI beyond the Mini
App), accessibility of the pictures.

# Test strategy and first test plan

One page of decisions for a small project with one maintainer. Context, commands and the coverage
snapshot are in [`.agents/qa-project-context.md`](../.agents/qa-project-context.md).

## Strategy

**What has to hold.** Each person gets every match of their teams, once, soon after full time,
and is told when something fails. Pictures that look slightly off matter less than a
missing, duplicated or misrouted message.

**Test levels.**

| Level | What | Tooling | Share |
|---|---|---|---|
| Unit and integration, offline | Parsing, windows, match finding, the ledger, rendering, every Worker route and command against fakes | pytest, `node --test` with SQLite D1 and fake `fetch` | Almost all tests |
| Contract, recorded data | Real primary/backup source/YouTube responses saved in `tests/fixtures/`, read by both the bot and the Worker | The same suites | Refresh when a source changes |
| End to end | One real run on the staging bot | `football-report.yml` with `target: staging` and `dry_run` | By hand before risky releases |

No browser end-to-end tests: the product is Telegram messages and pictures, and the Mini App page
is already covered by `worker/test/miniapp.test.js`.

**Quality gates.**

- Every PR (exists today): ruff, pytest, ESLint, Worker tests, both bundles.
- Coverage floors (a ratchet): CI fails if coverage drops below the floor.
  - Bot: line coverage, `fail_under` in `pyproject.toml` (82).
  - Worker: lines, branches and functions, `--test-coverage-*` in `worker/package.json`'s
    `test:coverage` (91, 81, 81), test files left out.
  - When a change raises coverage, raise the floor to the new whole number in the same change;
    never lower it to get a change through. Locally: `coverage run -m pytest && coverage report`,
    `cd worker && npm run test:coverage`.
- Before deploying the Worker or changing delivery: a staging run with `dry_run`.

**Rules for new tests.** Fake the network at the module boundary (the `patch` fixture,
`fakeFetch`); never call a live service from a test. A test for a detector, filter or parser covers
both a case that should pass and one that should not. A new test is checked by breaking the code it
covers once and seeing it fail.

## First test plan

Ordered by risk, then by how little is covered now.

| # | Area | Cases | Status |
|---|---|---|---|
| 1 | `futmorning/matches.py`: finding each morning's matches | Same match from both clubs built once; the primary and backup sources listings merged within 30 min; matches further apart kept separate; two clubs at the same kickoff stay two matches; range ends included; the backup source down; the primary source down falls back to the backup source; next fixture; YouTube channels combined | **Done**: `tests/test_matches.py`, 10 tests, 4 of 4 planted bugs caught |
| 2 | Worker `/last` | Result from the followed club's side; button to the full card; still answers without match details; no team followed | **Done**: `worker/test/commands.test.js`, 3 tests, 3 of 3 planted bugs caught |
| 3 | `futmorning/cli.py`: a run of the bot | Who is due now; people without teams left out; a match not yet finished waits and one over 12 hours old is left; with a time window, only kickoffs inside it; a match everyone has is skipped, one missing its link or still expecting a video is not; digest only for two or more new results; one bad match doesn't stop the others; the owner is alerted with the token hidden; `--dry-run`, `--date`, `--match`, `--refresh-images` | **Done**: `tests/test_cli.py`, 21 tests, 19 of 19 planted bugs caught |
| 4 | Worker `/next`, `/table`, `/follow`, `/unfollow`, `/timezone`, `/window`, `/settings` buttons | Next match with the morning promise only inside the window and only for followed teams; stored picture used when the primary source can't confirm it; tables for ongoing competitions with the club marked; follow picks the senior team, refuses duplicates, keeps the team limit (not for the owner), reuses a known YouTube channel; unfollow by any case; time zone from a city; window parsing and refusals; team order, confirm before dropping, window buttons, clear chat within 47 hours; only active users can press buttons | **Done**: `worker/test/commands.test.js` (22) and `worker/test/settings.test.js` (10), 25 of 25 planted bugs caught |
| 5 | `video.py`, `net.py` | Under the limit sent as it is; bitrate and 720p/480p from the length; three tries a fifth lower each, then an error; 250 kbps floor; length measured when unknown; ffmpeg installed only on GitHub; probe reading and bad output; a real clip shrunk with the real ffmpeg keeps its length and sound. HTTP errors never show the bot token; query and user agent; download size cap. `net.py` has no retries, so none are tested | **Done**: `tests/test_video.py` (20) and `tests/test_net.py` (4), 20 of 20 planted bugs caught |
| 6 | CI coverage ratchet | Floors at today's whole numbers; checked to pass now and to fail when a test file is removed (bot 77% < 78, Worker 89% < 91) | **Done**: `pyproject.toml`, `worker/package.json`, `.github/workflows/ci.yml` |

**Out of scope for now:** load (a handful of users), cross-browser (no web UI beyond the Mini
App), accessibility of the pictures.

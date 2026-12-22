# QA project context: FutMorning

Read by the QA skills before they ask anything. Facts here were observed in the repository on
2026-12-13 (commit `9142f68`); anything not observed is listed under Open questions.

## Product

A Telegram bot that sends each approved person the results of the teams they follow, for the
matches that kicked off in their overnight window: a digest, a match card, a lineups picture and a
highlights video or YouTube link. Small private user base, approved by the owner.

## Stack

| Part | Language / runtime | Where it runs |
|---|---|---|
| `bot.py`, `futmorning/` | Python 3.12 (CI), Pillow | GitHub Actions, `football-report.yml`, started by the Worker |
| `worker/` | TypeScript and JavaScript (ES modules), Cloudflare Workers, D1, Queues | Cloudflare |
| `settings.json` | Shared settings | Repository |

External services: Telegram Bot API, a primary data source and a backup one, YouTube RSS, Data API
and search (highlights), GitHub API (the Worker starts runs).

## Tests and commands

| Suite | Command | Framework | Count (2026-12-13) |
|---|---|---|---|
| Bot unit/integration | `pytest -q` | pytest, monkeypatched network (`tests/conftest.py` `patch` fixture), fixtures in `tests/fixtures/` and `tests/factories.py` | 102 |
| Bot lint | `ruff check .` | ruff | — |
| Worker unit/integration | `cd worker && npm test` | `node --test`, D1 on Node's built-in SQLite (`worker/test/helpers.js`), fake `fetch` | 102 |
| Worker lint | `cd worker && npm run lint` | ESLint 9 flat config | — |
| Worker bundle | `npx wrangler deploy --dry-run --outdir dist [--env staging]` | wrangler | — |

Install: `pip install -r requirements-dev.txt`; `cd worker && npm ci` (Node >= 22.18, which runs
the `.ts` files as they are).

## CI/CD

- `.github/workflows/ci.yml`: every PR and push to `main` runs bot lint + tests and Worker lint +
  tests + bundle. Coverage floors: bot lines 82% (`pyproject.toml`), Worker lines/branches/functions
  91/81/81% (`worker/package.json` `test:coverage`, Node >= 22.8 for the threshold flags).
- `.github/workflows/football-report.yml`: the production job itself (manual or Worker dispatch),
  with `dry_run` and `target: staging` inputs.
- Worker deploy: `npm run deploy` / `deploy:staging`, by hand.

## Environments

- Local: tests only; every external service is faked.
- Staging: a separate bot, Worker and D1 database (`docs/staging.md`).
- Production: the real bot.

## Risk areas (ranked)

1. Wrong people get the wrong matches: window and time zone selection (`schedule.py`,
   `matches.py`, `cli.py` planning, Worker `runs.ts`). Now covered on the bot side.
2. Duplicate or missing sends: the `deliveries` ledger, the queue and the dead-letter path.
3. Upstream data changes: primary/backup source/YouTube response shapes (`primary.py`, `backup.py`,
   `highlights.py`, Worker `primary.ts`).
4. User-facing commands answering wrongly: Worker `commands.js`, `settings.js`, `onboarding.js`. Commands and
   settings now covered; onboarding partly.
5. Video fetch and shrink under Telegram's 50 MB limit (`video.py`, needs ffmpeg). Now covered, including
   one real ffmpeg run (skipped where ffmpeg isn't installed).

## Coverage snapshot (line %, 2026-12-13, after this pass)

Bot: total 70% → 79%; `matches.py` 13% → 97%, `cli.py` 14% → 93%, `video.py` 21% → 100%,
`net.py` 33% → 100%. Lowest remaining: `store.py` 50%, `highlights.py` 52%.
Worker: total 85% → 94%; `commands.js` 30% → 73%, `settings.js` 19% → 95%. Lowest remaining:
`backup.ts` 61%, `primary.ts` 68%, `onboarding.js` 74%.

## Test data

`tests/fixtures/primary_team_8633.json` is hand-written and shared by both suites. Keep it in the primary source's
real shape: its fixtures carry `opponent` as well as `home` and `away` (checked against the live
team page on 2026-12-13), and the Worker's `/next` reads `opponent`.

## Open questions

- Should the staging bot get a scheduled smoke run (for example, a weekly `dry_run` of
  `football-report.yml` on staging)?

# Morning football report → Telegram

Runs free on GitHub Actions (your PC can be off), no API keys needed. Every morning it looks at the teams in `teams.json`, picks today's matches that **kicked off between 01:00 and 08:00 Singapore time**, and for each finished one sends:

1. **Match card image**: logos, score, scorers/red cards/VAR, team stats with comparison bars (xG, big chances, shots, passes...), player of the match
2. **Lineups image**: both teams on a pitch in formation with photos, colour-coded FotMob ratings, goal/assist/card/sub icons, and the substitutes
3. **Highlights video** played right in Telegram (from ESPN, shrunk under Telegram's 50 MB limit when needed)
4. **YouTube highlights link** instead, when ESPN has no video for that match

With the default window everything arrives at 07:05, and videos posted late follow at 08:05-12:05. Each item is sent once to each person.

## Where the data comes from

| | Gives | Notes |
|---|---|---|
| FotMob | The report | If it fails, the report comes from ESPN instead (no ratings or xG that day) |
| ESPN | Video clips | Only where ESPN has the rights: LaLiga yes, Champions League and Premier League no |
| YouTube RSS | Highlights link | The club's (and optional league) channels |

If a data source fails, a ⚠️ message with the error arrives in the chat.

## Setup

1. **Telegram bot**: message @BotFather, send `/newbot`, copy the token. Send your bot a message, then open `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy the number after `"chat":{"id":`.
2. **Secrets**: repo → Settings → Secrets and variables → Actions → add `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.
3. **Test**: Actions → "Football report" → Run workflow with `date` = a recent morning your team played (e.g. `2026-11-29`). Tick `dry_run` to see it in the log only.

## Friends and Telegram commands

A small free Cloudflare Worker (`worker/`) lets friends use the bot, each with their own teams, and answers commands right away.

**Who can use it.** A friend opens the bot in Telegram and sends `/start`. You get a message with **Approve / Decline** buttons; nobody gets reports until you approve them. Limits are in `worker/wrangler.toml`:

| Setting | Default | |
|---|---|---|
| `MAX_USERS` | 10 | People in total, you included. Waiting requests count; once full, new people are told it's full |
| `MAX_TEAMS` | 5 | Teams per friend (no limit for you) |
| `MAX_REPORTS` | 5 | `/report` requests per friend per day, so nobody can use up the free GitHub minutes |

Change a number, then run `npx wrangler deploy` in `worker/`. `/users` (only for you) lists everyone, with a button to remove each one. A declined person can't ask again; a removed one can.

**Commands**

| Command | Reply |
|---|---|
| `/next` | Next match for each of your teams, and whether it's in your morning window |
| `/last` | Last result with scorers and red cards, plus a **📊 Full card + highlights** button |
| `/table` | League table, your team marked ▶ |
| `/follow Liverpool` / `/unfollow Liverpool` | Your teams (FotMob and ESPN ids are found for you) |
| `/timezone London` | Your time zone (default Singapore) |
| `/window 01:00-08:00` | Which kickoffs you get each morning; they arrive by the end time |
| `/teams` | Your teams and settings |
| `/report` | Full card + highlights of your last match now, whatever time it kicked off |

Add a team name to ask about any team: `/table Arsenal`, `/next Barcelona`. Each person's commands, replies and reports are deleted the next morning, an hour before their window ends.

**How it fits together.** The Worker checks every hour and starts the GitHub workflow only when someone is in their delivery time (an hour before their window ends, until 5 hours after) and one of their matches still lacks the report or the video/link. On days without a match nothing runs at all, so it uses only a few GitHub minutes a month. Each match is built once; the video is uploaded to Telegram once and sent to every other follower by its Telegram file id, so more friends cost almost nothing. Users, teams, what each person was sent, and message ids are all in a Cloudflare D1 database, so the bot never commits to the repo; GitHub reaches them through the Worker using `BOT_API_URL` (variable) and `BOT_API_KEY` (secret). `teams.json` keeps the shared settings (aliases, short names, league channels); its `teams` list is only used to set up your own account the first time, or if the Worker isn't set up.

**Setup** (once, about 5 minutes):

1. Make a free account at [dash.cloudflare.com](https://dash.cloudflare.com/sign-up). No card is needed.
2. Make a GitHub token at [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new):
   - Repository access: only this repo.
   - Permissions: **Contents** and **Actions** read and write.

   When it expires, `/report` replies with a "GitHub … 401" error: make a new one and run `npx wrangler secret put GITHUB_TOKEN` in `worker/`.
3. With [Node.js](https://nodejs.org) and the GitHub CLI (`gh auth login`) installed, run the script and follow its prompts:
   ```powershell
   pwsh -ExecutionPolicy Bypass -File worker\setup.ps1
   ```
   It is safe to run again: it skips what's done, redeploys and reconnects Telegram.

Free plan limits (100,000 requests and 5 million database reads a day) are far above what a group of friends uses. GitHub's 2,000 free minutes a month (per account, shared by all your private repos) are hardly touched: a match morning takes a few runs of 1-3 minutes. Logs: `npx wrangler tail` in `worker/`.

## Adding a team

With the Worker, send `/follow <team>`. Without it, add an entry to `teams` in `teams.json`:

```json
{ "name": "Liverpool", "fotmob": 8650, "espn": 364, "youtube": ["<channel id>"] }
```

- `fotmob`: the number in the team's FotMob page URL (`fotmob.com/teams/8650/overview/liverpool`).
- `espn`: the number in the team's ESPN page URL (`espn.com/soccer/club/_/id/364/liverpool`).
- `youtube`: channel ids for the highlights link (channel page → View source → search `channelId`). Can be `[]`.
- A match between two of your teams is reported once.

**League YouTube channels** (checked for every match in that league), keyed by FotMob league id (the number in `fotmob.com/leagues/87/...`; 87 is LaLiga):

```json
"league_channels": { "87": ["<LaLiga channel id>"] }
```

**Names that don't match.** A YouTube video only counts if its title names both teams. If a channel writes a team differently, add it under `aliases`, e.g. `"Tottenham": ["Spurs"]`.

## Options in teams.json

- `all_clips`: `false` sends just the highlights video. `true` also sends ESPN's individual goal/red-card clips.
- `clear_after_days`: `1` (default) deletes the bot's messages from earlier days at each morning run, so the chat only shows today's reports. `2` keeps yesterday's too, `0` never deletes. Telegram only lets a bot delete its messages within 48 hours, so messages are deleted the next morning or never. Message ids are kept in `messages.json`.
- `window_start` / `window_end`: kickoff window in local time. If you change the schedule too, edit the `cron` lines in the workflow (UTC = Singapore minus 8 hours, so 07:05 is `5 23 * * *`).

## Limits

- No video for competitions ESPN doesn't cover; you get the YouTube link then (if the club posts one).
- Videos over 50 MB are re-encoded on the GitHub server, which adds about a minute to that run.
- A match still unfinished at the 09:05 run is skipped.

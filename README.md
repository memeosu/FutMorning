# Morning football report → Telegram

Runs free on GitHub Actions (your PC can be off), no API keys needed. Every morning it looks at the teams in `teams.json`, picks today's matches that **kicked off between 01:00 and 08:00 Singapore time**, and for each finished one sends:

1. **Match card image**: logos, score, scorers/red cards/VAR, team stats with comparison bars (xG, big chances, shots, passes...), player of the match
2. **Lineups image**: both teams on a pitch in formation with photos, colour-coded FotMob ratings, goal/assist/card/sub icons, and the substitutes
3. **Highlights video** played right in Telegram (from ESPN, shrunk under Telegram's 50 MB limit when needed)
4. **YouTube highlights link** instead, when ESPN has no video for that match

Runs at 07:05 and 07:35 (everything by 08:00), plus 09:05 for anything posted late. Each item is sent once: `state.json` keeps track.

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

## Telegram commands (optional)

A small free Cloudflare Worker (`worker/`) answers commands in the chat right away:

| Command | Reply |
|---|---|
| `/next` | Next match for each team, and whether it's in the morning window |
| `/last` | Last result with scorers and red cards, plus a **📊 Full card + highlights** button |
| `/table` | League table, your team marked ▶ |
| `/follow Liverpool` / `/unfollow Liverpool` | Edits `teams.json` in this repo (FotMob and ESPN ids are found for you) |
| `/teams` | Who you follow |
| `/report` | Full card + highlights of the last match now, whatever time it kicked off |

Add a team name to ask about any team: `/table Arsenal`, `/next Barcelona`. Only your chat id gets answers. Command messages and replies are deleted each morning at 06:55, like the reports.

The button and `/report` start this workflow with the match id (`bot.py --match`), so the images and video still come from GitHub Actions, about 2 minutes later.

**Setup** (once, about 5 minutes):

1. Make a free account at [dash.cloudflare.com](https://dash.cloudflare.com/sign-up). No card is needed.
2. Make a GitHub token at [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new):
   - Repository access: only this repo.
   - Permissions: **Contents** read and write, **Actions** read and write.

   When it expires, `/follow` and `/report` reply with a "GitHub … 401" error. Make a new token and run `npx wrangler secret put GITHUB_TOKEN` in `worker/`.
3. Run the setup script and follow its prompts. It logs in to Cloudflare, deploys, asks for the bot token, chat id and GitHub token, then connects Telegram:
   ```powershell
   powershell -ExecutionPolicy Bypass -File worker\setup.ps1
   ```

Free plan limits (100,000 requests a day) are far above what one chat uses. Logs: `npx wrangler tail` in `worker/`.

## Adding a team

Send `/follow <team>` (see above), or add an entry to `teams` in `teams.json`:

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

# Morning football report → Telegram

Runs free on GitHub Actions (your PC can be off). Every morning it looks at the teams in `teams.json`, picks today's matches that **kicked off between 01:00 and 08:00 Singapore time**, and for each finished one sends:

- Score, goal timeline with running score (pens, own goals, missed pens, reds, VAR), team stats, player ratings
- The highlights link in the same message (Telegram shows the video inline). If it isn't uploaded yet, a later run sends it on its own.

Runs at 07:05 and 07:35 (reports by 08:00), plus 09:05 to send any highlights that went up late. Each match is sent once: `state.json` keeps track.

## Setup (about 10 minutes, doable from a phone)

1. **Telegram bot**: message @BotFather, send `/newbot`, copy the token. Send any message to your new bot, then open `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy `chat.id`.
2. **API-Football key**: register free at dashboard.api-football.com and copy the key (free plan = 100 requests/day; this bot uses about 1 per team plus 3 per match).
3. **GitHub**: create a *private* repo and upload this folder as it is:
   - `bot.py` and `teams.json` at the root
   - `.github/workflows/football-report.yml`
4. **Secrets**: repo → Settings → Secrets and variables → Actions → add `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `API_FOOTBALL_KEY`.
5. **Test**: Actions → "Football report" → Run workflow. Tick `dry_run` the first time to see it in the log only.
   - `date` = a recent morning a team of yours played (e.g. `2026-11-29`): runs that day exactly as the schedule would.
   - `fixture` = one fixture id: reports that match whatever time it kicked off.

## First thing to check

**This season's data on the free plan.** Do the `date` test with a recent match. If API-Football answers with a plan or season error, the free plan doesn't cover the current season and you'd need a paid plan.

## Adding a team

Add an entry to `teams` in `teams.json`:

```json
{ "id": 40, "name": "Liverpool", "youtube": ["<channel id>"] }
```

- `id`: the team's API-Football id (dashboard → Teams, or `/teams?search=liverpool`).
- `youtube`: channel ids to look for highlights. Find one by opening the channel page → View source → search `channelId`. Leave it `[]` if you only want the stats.
- A match between two of your teams is reported once.

**Highlights from league channels.** Clubs often can't post highlights for every competition, for example the Champions League. You can add league channels by API-Football league id, and they're checked for every match in that league:

```json
"league_channels": { "140": ["<LaLiga channel id>"], "42": ["<league channel id>"] }
```

**Names that don't match.** A video only counts if its title names both teams (words like "Real", "FC", "Club" are ignored). If a channel writes a team differently from API-Football, add it under `aliases`, e.g. `"Tottenham": ["Spurs"]`.

## Changing the time window

Edit `window_start` / `window_end` in `teams.json` (local time) and the `cron` lines in the workflow (UTC: Singapore minus 8 hours, so 07:05 is `5 23 * * *`).

## Limits

- Ratings are API-Football's own, not SofaScore/FotMob (those block cloud servers).
- No cut video clips (YouTube blocks downloads from cloud servers). You get the highlights link.
- A match that's still unfinished at the 09:05 run is skipped.
- If a run fails, the bot sends a short ⚠️ message to the chat with the error.

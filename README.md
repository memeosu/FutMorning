# FutMorning ⚽☕

Your football, delivered to Telegram by breakfast.

I follow Real Madrid from Singapore, so most of their matches kick off somewhere between 1am and 5am my time. I'm asleep for them. Every match day my morning started the same way: open a football app for the score, scroll through the stats and player ratings, then go digging on YouTube for the highlights. It's my hobby, and it had started to feel like a chore.

So I wrote a script to do it for me. It ran overnight on GitHub while my PC was off, found the Real Madrid match, and had the score, stats and highlights video waiting in Telegram when I woke up. One club, one person, one chat.

Once that worked, I figured plenty of people have the same problem with their own club and their own time zone. So I opened it up: anyone I approve can join the bot, follow whichever teams they like, and set their own morning. It's built so that each extra person costs next to nothing: every match is put together once and shared with everyone who follows it.

## What you get

Each person follows their own teams, and every morning gets the matches that **kicked off in their overnight window** (default 01:00–08:00 their time), by the end of it:

0. **Overnight digest**, when two or more of your matches finished: one picture of every result, grouped by league in your team order, with WIN/DRAW/LOSS, kickoff time and player of the match. The full cards below follow the same order.
1. **Match card image**: league-coloured stripe, logos in a glow of each club's colour, score, scorers/red cards/VAR, team stats with comparison bars in the clubs' colours (xG, big chances, shots, passes...), player of the match, next match
2. **Lineups image**: both teams on a pitch in formation with photos, colour-coded player ratings, goal/assist/card/sub icons, and the substitutes
3. **Tactical breakdown**, when the [match analyst](#match-analyst) is set up: why the match went the way it did, from your side ("why Madrid lost the midfield"), each point backed by a number
4. **Highlights video** played right in Telegram, where one is available, shrunk under Telegram's 50 MB limit when needed
5. **YouTube highlights link** when there's no video for that match. It works for any team you follow: the link comes from the club's own channel, or the league's (Premier League, Serie A...)

Commands like `/next`, `/last` and `/table` answer at any time; `/next` and `/table` answer with pictures (below), and `/settings` changes your teams and window with buttons. Everything is free and runs in the cloud, so your PC can be off. Each person's chat is cleared each morning before the new reports.

## How it works

| Part | Where | Does |
|---|---|---|
| `worker/` | Cloudflare Workers (free) | Answers Telegram commands, keeps users, teams and what was sent in a D1 database, clears old messages, starts the GitHub run when someone's morning is due, and sends what's already uploaded from a queue |
| `bot.py`, `futmorning/` | GitHub Actions (free) | Draws the cards and the `/next` and `/table` pictures, fetches and shrinks the video, and uploads each one to Telegram once |
| `analyst/` | Kubernetes, or any container host | The [match analyst](#match-analyst): writes the tactical breakdown. Optional |
| `settings.json` | This repo | Shared settings (below) |

The Worker checks every hour. It starts the workflow only when someone is in their delivery time (as soon as a match in their window has finished, until 5 hours after the window ends) and one of their matches still lacks the report or the video/link. Days without a match use no GitHub minutes at all. Each match is built once; each card and video is uploaded to Telegram once and sent to every other follower by its Telegram file id, so more friends cost almost nothing.

Nothing is sent twice. Every send is a row in the `deliveries` table, one per match, chat and kind (report, link, video): it's claimed before it goes out and marked sent or failed after, so a retried or overlapping run skips what's already gone. Followers whose messages need no upload are handed to the Worker's delivery queue (Cloudflare Queues, free), one job per person with their messages in order. The queue sends them within seconds, waits and retries when Telegram says to slow down, and after 5 failed tries puts the job on a dead-letter queue, which marks it failed (the next run tries again) and tells you.

| Data | Gives | Notes |
|---|---|---|
| Primary data source | The report, fixtures, tables | If it fails, the report comes from a backup source instead (no ratings or xG that day) |
| YouTube | Highlights link | The official channels of the two clubs and the league, read through their free RSS feeds. See [Highlights links](#highlights-links) |

If a data source fails, a ⚠️ message with the error is sent to you.

## Match analyst

The card shows what happened; the breakdown says why. `analyst/` is a small service with a [LangGraph](https://langchain-ai.github.io/langgraph/) agent inside: the bot sends it a finished match's stats and events over REST, and it sends back a headline, three to five points and a verdict, which the bot sends after the match card.

The agent starts from the plain facts (score, goals, red cards, the headline numbers, whose side the reader is on), then digs with its tools until it has a story the numbers back up:

| Tool | Gives |
|---|---|
| `stats_lookup` | Any team stat for the whole match or either half, so it can see what changed after the break |
| `xg_timeline` | xG and shots spell by spell, with the goals and red cards marked, and the best chances |
| `head_to_head` | The two teams' earlier meetings |
| `match_events` | Goals, missed penalties, red cards, VAR and substitutions |
| `player_ratings` | Ratings for each side, the formations and the player of the match |

It hands in with a `submit_analysis` tool, so the answer always has the same shape. After six rounds of tool calls it's told to hand in; a model that still doesn't is stopped there.

Each match is analysed once per side that someone follows, and the answer is kept in the match's state, so later runs don't pay for it again. When the analyst is down or slow, everything else goes out as usual. The model is DeepSeek's by default (`ANALYST_MODEL`, any LangChain `provider:model`). Running it, with the bot as a Kubernetes CronJob beside it: [docs/kubernetes.md](docs/kubernetes.md). Without `ANALYST_URL` set, the bot works as before.

## Pictures for /next and /table

`/next` shows your next 7 days as a picture, by day in your time, with each match marked **Morning report** or **Not in your morning window**. `/table` shows each of your leagues as a picture, your clubs highlighted and the European and relegation places coloured; with more than one league, buttons under it switch between them in the same message.

The Worker can't draw them (Cloudflare's free plan allows about 10 ms of work per request), so the GitHub run draws them after each report run and stores them in the Worker, which sends them instantly. When someone's pictures are missing or a day old, the Worker starts a short drawing run (about a minute, at most every 3 hours). After you follow or drop a team or change your window or time zone, `/next` and `/table` answer in text until the next drawing run. `/next Arsenal` and `/table Arsenal` always answer in text.

## Highlights links

For each match the bot reads the YouTube feed of the followed club's official channel, then the opponent's, then the league's (Premier League, LALIGA EA SPORTS, Serie A...). A video counts only if it was posted after kickoff and its title names both teams and says highlights (or resumen, resumo, sintesi, zusammenfassung).

The official channels are found automatically and saved in the Worker, so each club or league is looked up only once:

1. Channels in `settings.json`, if you've listed any.
2. With a `YOUTUBE_API_KEY` secret: the [YouTube Data API](https://developers.google.com/youtube/v3) searches for the club's channel and keeps the most-subscribed one whose name is the club's own. That costs about 100 of the 10,000 free daily quota units per new club, and 1 unit to check that a video is under 20 minutes. Reading the feeds afterwards is free.
3. Without a key, or if the quota runs out: the bot searches youtube.com for the match and accepts only a verified channel named after one of the clubs or the league. The channel of the video it finds is saved for next time.

A club with no official channel found is looked up again after 30 days.

## Commands

| Command | Reply |
|---|---|
| `/next` | Your next 7 days as a picture (text for `/next Arsenal`), and whether each match is in your morning window |
| `/last` | Last result with scorers and red cards, plus a **📊 Full card + highlights** button |
| `/table` | Your league tables as pictures with buttons to switch league (text with your team marked ▶ for `/table Arsenal`) |
| `/follow Liverpool` / `/unfollow Liverpool` | Your teams (found for you by name; `/follow` alone shows buttons) |
| `/timezone London` | Your time zone (default Singapore; `/timezone` alone shows buttons) |
| `/window 01:00-08:00` | Which kickoffs you get each morning; they arrive by the end time |
| `/settings` | Your teams with ⬆️ (reorder: the first leads your digest and tables) and ✖️ (asks before dropping), morning window presets, and shortcuts to `/next`, `/table` and `/report` |
| `/clear` | Asks, then deletes the bot's messages and your commands from the last 48 hours (also a 🧹 button in `/settings`). Telegram doesn't let bots delete older messages |
| `/teams` | Your teams and settings |
| `/report` | Full card + highlights of your latest match now, whichever of your teams played it and whatever time it kicked off (`/report Arsenal` for one team) |
| `/users` | Only for you: everyone using the bot, with a button to remove each one |

Following more than one team? `/next`, `/last`, `/table` and `/report` first ask which team with buttons, plus **All**; `/report` lists each match of the last week with its score. Add a team name to skip the question or to ask about any team: `/table Arsenal`, `/next Barcelona`.

## Friends

A friend opens the bot in Telegram and sends `/start`. What happens next depends on the sign-up mode, which you switch on the [admin page](#admin-page):

- **Open**: they're in straight away, up to `MAX_SIGNUPS_DAY` a day. You get a message saying who joined, with **Remove** and **Ban** buttons. Anyone past the day's limit waits for you as below.
- **Approval**: you get a message with **Approve / Decline / Ban** buttons; nobody gets anything until you approve them.
- **Closed**: nobody new can join.

**Invite links** can carry a tag, so you know where each person came from: `https://t.me/<your bot>?start=github` or `?start=portfolio` (letters, digits, `-` and `_`, up to 32). The tag is saved when they first join, shown in the owner's join message, in `/users` (with a count per tag) and in a **From** column on the admin page. Links without a tag work as before.

Setting up takes two taps. The welcome message's **Set up in the app** button (or the **Settings** menu button) opens a screen of club crests: tap your teams, tap **Start**. That one step joins them (in Open mode), follows the teams, takes the time zone from their phone and keeps the default window (01:00–08:00); the summary lands in the chat. In the chat itself it's just as short: tap a team, then a city. Teams, time zone and window can all be changed later in the app or with `/settings`. A declined person can't ask again; a removed one can; a banned one is ignored completely.

To stop abuse, whatever the mode: bot accounts are ignored, each person can send at most `MAX_PER_MINUTE` messages or button presses a minute (they're told once to slow down), and anyone who hasn't picked a team 3 days after joining is removed, so drive-by sign-ups don't hold places. Requests you never answered expire after 14 days. Limits are in `worker/wrangler.toml`:

| Setting | Default | |
|---|---|---|
| `MAX_USERS` | 10 | People in total, you included. Waiting requests count; once full, new people are told it's full |
| `MAX_SIGNUPS_DAY` | 3 | Open sign-ups a day; more wait for you |
| `MAX_PER_MINUTE` | 20 | Messages and button presses per person per minute (none for you) |
| `MAX_TEAMS` | 5 | Teams per friend (no limit for you) |
| `MAX_REPORTS` | 5 | `/report` requests per friend per day, so nobody can use up the free GitHub minutes |
| `SIGNUP` | `open` | The sign-up mode until you change it on the admin page (`open`, `approval` or `closed`) |

Change a number, then run `npx wrangler deploy` in `worker/`.

## Settings app

The **Settings** button next to the message box (and the button on `/settings` and in the welcome message) opens a Telegram Mini App with everything on one screen:

- **Teams**: search any team (with crests) or tap a popular club, reorder them (the first leads the digest and tables), remove one
- **Time zone**: one tap for the phone's own zone, a few common cities, or type any city
- **Morning report**: four common windows or any hours, with a line saying when reports arrive. Times read the way the phone shows them ("1 am" or "01:00")
- **Done**: closes the app and sends a summary to the chat

It takes after iOS settings: large titles that hand over to a frosted bar as you scroll, inset grouped lists on Telegram's light or dark theme, system type, one green accent. Adding a team and picking a time zone open as pages that slide in from the right and close with Telegram's Back button. Swipe left on a team to remove it (or tap **Edit**), with Undo instead of a confirm dialog; in Edit, drag the handles to reorder. Everything you touch follows the finger and settles on a spring from [Motion](https://motion.dev) (the vanilla Framer Motion, served by the Worker at `/app/motion.js`; `worker/scripts/vendor-motion.mjs` regenerates it), so any motion can be caught mid-way. Reduced-motion settings keep only fades; reduced transparency makes the frosted surfaces solid.

People who haven't joined can set up from the app straight away, by the same rules as `/start` (with Approval on, the app asks the owner and waits). The app is served by the Worker at `/app`; every request carries Telegram's signed `initData`, which the Worker checks with the bot token, so it knows who's asking without a login. The menu button is set by `/setup`, and by the hourly clean-up after a deploy.

## Admin page

Open the Settings app and tap **Admin dashboard** (only you see it): Telegram vouches it's you, so you're signed in straight away. Or send `/admin` to the bot: it answers with a button that opens `https://<your worker>/admin` and signs that browser in for 7 days; the button works once, for 10 minutes, and only your chat gets one. No password to keep.

| Section | Shows | You can |
|---|---|---|
| Top | Places used, people waiting, today's open sign-ups, the delivery queue's depth and oldest job, what was sent and what failed in the last 3 days | |
| Sign-up | The mode | Switch between open, approval and closed |
| Users | Everyone: status, teams, time zone and window, when they joined and were last seen, `/report` use today | Approve, decline, remove, ban, unban |
| Deliveries | Messages that failed (with Telegram's error) or got stuck when a run died mid-send | Dismiss one, or send a stuck one again |
| Quotas | Today and the last 7 days: YouTube API units (10,000 a day free), Cloudflare Queues operations (10,000 a day free), data source requests, queued Telegram messages, GitHub runs, sign-ups; and GitHub's API limit left this hour | |
| Report runs | The last 5 GitHub runs, with links to their logs | Start a run now |

## settings.json

Shared by everyone:

- `all_clips`: `false` sends just the highlights video. `true` also sends individual goal/red-card clips where available.
- `team_channels`: extra YouTube channels for a team's highlights link, keyed by the team id from the primary data source (8633 is Real Madrid). Optional: official channels are found automatically. To find a channel id: channel page → View source → search `channelId`.
- `league_channels`: YouTube channels checked for every match in a league, keyed by the league id from the primary data source (87 is LaLiga).
- `aliases`: a YouTube video only counts if its title names both teams. If a channel writes a team differently, add it, e.g. `"Tottenham": ["Spurs"]`.
- `short_names`: shorter names for the reports, e.g. `"Athletic Club": "Athletic"`.

## Setup

1. **Telegram bot**: message @BotFather, send `/newbot`, copy the token. Send your bot a message, then open `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy the number after `"chat":{"id":`. That's your chat id.
2. **GitHub secrets**: repo → Settings → Secrets and variables → Actions → add `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.
   Optional: `VIDEO_SOURCES`, a private `sources.py` module (base64) for in-chat highlight videos; it isn't in this repo, and without it the bot sends the YouTube link instead.
   Optional but recommended: `YOUTUBE_API_KEY`, for finding official highlights channels. In [Google Cloud Console](https://console.cloud.google.com/): create a project, enable **YouTube Data API v3** (APIs & Services → Library), then Credentials → Create credentials → API key, and restrict the key to that API. It's free and needs no card.
3. **Cloudflare**: make a free account at [dash.cloudflare.com](https://dash.cloudflare.com/sign-up). No card is needed.
4. **GitHub token** for the Worker: [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new), repository access only this repo, permission **Actions: Read and write** (it only starts the workflow).
5. With [Node.js](https://nodejs.org) and the GitHub CLI (`gh auth login`) installed, run the setup script and follow its prompts. It asks for the bot token, chat id and GitHub token, deploys the Worker and links it to GitHub:
   ```powershell
   pwsh -ExecutionPolicy Bypass -File worker\setup.ps1
   ```
   It's safe to run again: it skips what's done, redeploys and reconnects Telegram.
6. Send `/follow <your team>` to the bot.

To test without waiting for a match: Actions → "Football report" → Run workflow with `date` = a recent morning your team played, and tick `dry_run` to see it in the log only (the images are attached to the run).

When the GitHub token expires, `/report` replies with a "GitHub … 401" error: make a new one and run `npx wrangler secret put GITHUB_TOKEN` in `worker/`.

## Monitoring

Nothing fails silently; you hear about it in two places:

| Something breaks in | You get |
|---|---|
| A report run (GitHub Actions) | A ⚠️ message in your chat with the error, and the run fails (red) on GitHub, which emails you |
| The Worker: the hourly check, the clean-up, a Telegram update, or a queued message that failed every try | A ⚠️ message in your chat with the error, at most once every 6 hours for the same problem |

An expired GitHub token, for example, shows up within the hour as "the hourly check for reports to send failed … GitHub … 401".

For an overview (failed messages, the queue, quotas), open the [admin page](#admin-page). To look closer, the Worker keeps every log line and error for 3 days (free): Cloudflare dashboard → Workers → football-report-bot → **Logs**, or `npx wrangler tail` in `worker/` to watch live. Query strings are left out of the logs, so the `/setup?key=` secret isn't stored. The report runs' logs are under Actions on GitHub.

## Development

```
bot.py              entry point for the GitHub run (python bot.py --help)
futmorning/         the bot, one module per job: primary, backup, highlights, delivery, telegram, pictures, render...
worker/src/         the Worker: index.js routes requests; commands, onboarding, settings, runs, pictures, db...
                    miniapp.js is the Settings app's API, miniapp-page.js its page; vendor/motion.js the bundled Motion
worker/scripts/     vendor-motion.mjs rebuilds vendor/motion.js
analyst/            the match analyst: match_analyst/ (schema, tools, graph, app), its tests and Dockerfile
deploy/k8s/         the bot CronJob and the analyst Deployment (kubectl apply -k deploy/k8s)
tests/              bot tests (pytest), and the fixtures both test suites share
worker/test/        Worker tests (node --test), with D1 on Node's built-in SQLite
docs/staging.md     a second bot to try changes on first
docs/kubernetes.md  running the bot and the analyst in a cluster
```

Run the tests before pushing; CI runs the same on every pull request (`.github/workflows/ci.yml`):

```
pip install -r requirements-dev.txt
ruff check . && pytest
cd analyst && pip install -r requirements-dev.txt && pytest
cd worker && npm ci && npm run lint && npm test
```

Nothing in the tests touches the network, Telegram or your database: the primary and backup sources and YouTube data come from small hand-written fixtures in `tests/`, and the analyst's tests use a scripted model.

Some rules the tests hold the code to:

- **The bot and the Worker compute the same picture fingerprints** (`next_sig`/`table_sig` in `futmorning/pictures.py`, `nextSig`/`tableSig` in `worker/src/pictures.js`). Both are checked against `tests/fixtures/primary_team_8633.sigs.json`. Change one, change the other, then the golden file.
- **Nothing is sent twice.** Each match is built once; each chat's progress is saved as soon as something is sent.
- **`bot.py` keeps every name it has**, because the private video sources module is handed it in `sources.setup()`.
- **The bot and the analyst agree on the request.** `tests/fixtures/analysis_request.json` is what the bot sends for the fixture match; the analyst's tests read it. Change the payload, then that file.
- **Database changes are numbered migrations** in `worker/src/db.js`, run once each. Add the next number; never edit one that's been deployed.

Try changes on the [staging bot](docs/staging.md) before merging them: `npm run deploy:staging` in `worker/` deploys the Worker, and the staging runs use the branch set in its `GITHUB_REF`.

## Limits

- No video for some competitions; you get the YouTube link then. If neither club nor the league has uploaded highlights within 30 hours, nothing is sent.
- Without `YOUTUBE_API_KEY`, new clubs are found with a YouTube search. Channels already saved keep working either way.
- Videos over 50 MB are re-encoded on the GitHub server, which adds about a minute to that run.
- A match not finished 5 hours after your window ends is skipped (use `/report` later).
- Free plans: Cloudflare allows 100,000 requests and 5 million database reads a day. GitHub gives 2,000 Actions minutes a month per account, shared by your private repos; a match morning takes a few runs of 1–3 minutes, and the daily picture run about a minute. Logs: `npx wrangler tail` in `worker/`.

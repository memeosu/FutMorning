# Staging bot

A second, private copy of FutMorning to try changes on before they reach anyone: its own Telegram bot, its own Worker and its own database. Your real bot, its users and its data are never touched.

It runs the same GitHub workflow as the real bot. The staging Worker asks for its runs with `target: staging`, so they use the **staging** GitHub environment's secrets (the staging bot's token and Worker) instead of the repository's, and the branch in its `GITHUB_REF`.

## Set it up once

1. **A second Telegram bot.** Message @BotFather, send `/newbot` (e.g. *FutMorning Staging*), copy the token. Send it a message; your chat id is the same as for the real bot.

2. **Its database.** In `worker/`:
   ```
   npx wrangler d1 create football-report-staging
   ```
   Copy the `database_id` it prints into `[[env.staging.d1_databases]]` in `worker/wrangler.toml`.
   And its delivery queues (free):
   ```
   npx wrangler queues create football-report-staging-deliveries
   npx wrangler queues create football-report-staging-deliveries-dlq
   ```

3. **Its secrets.** In `worker/`, for each of these run `npx wrangler secret put <NAME> --env staging` and paste the value:
   - `TELEGRAM_BOT_TOKEN`: the staging bot's token
   - `TELEGRAM_CHAT_ID`: your chat id
   - `WEBHOOK_SECRET`: any long random string
   - `BOT_API_KEY`: another long random string (not the real bot's)
   - `GITHUB_TOKEN`: the same kind of token as the real Worker's (Actions: read and write on this repo); the same token works
   - `DEEPSEEK_API_KEY` (optional, for `/ask`) and `MCP_API_KEY` (optional, for `/mcp`: a long random string)

4. **Deploy it**, then connect Telegram to it:
   ```
   npm run deploy:staging
   ```
   Open `https://football-report-bot-staging.<your-subdomain>.workers.dev/setup?key=<WEBHOOK_SECRET>`. It answers with the webhook it set.

5. **The staging GitHub environment.** On GitHub: the repo → Settings → Environments → New environment → `staging`. Add:
   - Secrets: `TELEGRAM_BOT_TOKEN` (staging bot), `TELEGRAM_CHAT_ID`, `BOT_API_KEY` (the staging one from step 3)
   - Variable: `BOT_API_URL` = the staging Worker's address from step 4

   `VIDEO_SOURCES` and `YOUTUBE_API_KEY` come from the repository's secrets, so they don't need copying, and nor does `DEEPSEEK_API_KEY` for the match analyst.

   (The real bot's runs use an environment called `production`. GitHub creates it on the first run; it needs nothing in it, as the repository's secrets are used.)

6. Send `/start` to the staging bot, then tap **Set up in the app** (or pick a team in the chat).

## Try a change

- **The Worker:** deploy your branch with `npm run deploy:staging` and use the staging bot.
- **The bot (Python):** push your branch, set `GITHUB_REF = "<your branch>"` under `[env.staging.vars]` in `worker/wrangler.toml` and run `npm run deploy:staging`. Staging runs now use your branch's code. Or start one by hand: Actions → Football report → Run workflow → pick your branch, `target: staging`; tick `dry_run` to only see it in the log.

Set `GITHUB_REF` back to `main` when you're done.

Logs: `npx wrangler tail --env staging` in `worker/`.

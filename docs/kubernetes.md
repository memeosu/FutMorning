# Running on Kubernetes

The bot can run in a Kubernetes cluster instead of GitHub Actions, as two parts:

| Part | Kind | Does |
|---|---|---|
| `bot` | CronJob, hourly at :05 | `python bot.py`: the overnight fetch. Works out who's in their delivery time, builds each match once, asks the analyst for the breakdown, sends everything |
| `analyst` | Deployment + Service | The match analyst (`analyst/`): a LangGraph agent behind FastAPI, reached only by the bot |

The Worker stays on Cloudflare: it still answers Telegram, keeps the users and the deliveries ledger, and runs the delivery queue. Only the report runs move.

```
Telegram ⇄ Worker (Cloudflare) ⇄ bot CronJob ──REST──▶ analyst ──▶ the model's API
                                      │
                                      └──▶ data sources, YouTube, Telegram uploads
```

## Images

`.github/workflows/images.yml` builds both images on every push to `main` that touches them and publishes them to GitHub's container registry:

- `ghcr.io/memeosu/futmorning-bot` (`Dockerfile`: Python, Pillow, ffmpeg, the fonts)
- `ghcr.io/memeosu/futmorning-analyst` (`analyst/Dockerfile`)

Each is tagged with the commit and `latest`. The packages are private at first: either make them public (GitHub → your profile → Packages → the package → Package settings), or give the cluster a pull secret.

To build them yourself:

```bash
docker build -t futmorning-bot .
```

```bash
docker build -t futmorning-analyst analyst/
```

## Secrets

Create them once, in the `futmorning` namespace:

```bash
kubectl create namespace futmorning
```

```bash
kubectl -n futmorning create secret generic bot \
  --from-literal=TELEGRAM_BOT_TOKEN=... \
  --from-literal=TELEGRAM_CHAT_ID=... \
  --from-literal=BOT_API_KEY=... \
  --from-literal=YOUTUBE_API_KEY=...
```

```bash
kubectl -n futmorning create secret generic analyst \
  --from-literal=DEEPSEEK_API_KEY=... \
  --from-literal=ANALYST_API_KEY="$(openssl rand -hex 32)"
```

`BOT_API_KEY` is the one the Worker already has (`npx wrangler secret list` shows its name, not its value: use the value you set). `ANALYST_API_KEY` is new: the bot sends it, the analyst checks it, and both read it from the `analyst` secret.

Optional, for in-chat videos: the private video sources module, under the key `sources.py`:

```bash
kubectl -n futmorning create secret generic video-sources --from-file=sources.py
```

Without it, the bot sends the YouTube link, as on GitHub without `VIDEO_SOURCES`.

## Deploy

Set your Worker's address in `deploy/k8s/kustomization.yaml` (`BOT_API_URL`), then:

```bash
kubectl apply -k deploy/k8s
```

Then tell the Worker the cluster runs the hourly report, so it doesn't start a GitHub run for the same work: in `worker/wrangler.toml` set `RUNNER = "kubernetes"`, and in `worker/` run `npx wrangler deploy`. The Worker still works out what's due each hour and logs it, and `/report` and the picture redraws still start GitHub runs (they're on demand and need nothing from the cluster).

To try a run now rather than wait for :05:

```bash
kubectl -n futmorning create job --from=cronjob/bot bot-now
```

```bash
kubectl -n futmorning logs -f job/bot-now
```

## The analyst

| Setting | Default | |
|---|---|---|
| `ANALYST_MODEL` | `deepseek:deepseek-v4-pro` | Any LangChain `provider:model`. Another provider needs its LangChain package added to `analyst/requirements.txt` and its own key in the `analyst` secret |
| `ANALYSIS_TIMEOUT` | `240` | Seconds for one analysis, tool calls included. A typical one takes 1–2 minutes |
| `ANALYST_API_KEY` | (required) | The service won't start without it |

It answers `GET /healthz` (liveness), `GET /readyz` (readiness) and `POST /v1/analyses`. A NetworkPolicy lets only the bot's pods reach it, on clusters whose network plugin enforces NetworkPolicies.

Each match is analysed once per side that someone follows: the bot keeps the answer in the match's state on the Worker, so later runs (for a late video) don't ask again, and the analyst keeps its own answers for 6 hours too. When the analyst is down or slow, the card, video and link go out as usual without the breakdown, and the next run asks again.

## Keeping GitHub Actions instead

Nothing here is required. On GitHub Actions, set the repository variable `ANALYST_URL` and the secret `ANALYST_API_KEY` to an analyst that's reachable from the internet (behind HTTPS) and the report runs send breakdowns too. Without `ANALYST_URL`, they send what they always have.

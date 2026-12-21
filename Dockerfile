# The bot (bot.py): docker build -t futmorning-bot .
# Runs as the Kubernetes CronJob in deploy/k8s, or anywhere: docker run --env-file ... futmorning-bot
FROM python:3.12-slim

# ffmpeg shrinks videos over Telegram's 50 MB limit
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY bot.py settings.json ./
COPY futmorning ./futmorning
COPY fonts ./fonts

# the private video sources module, if any, is mounted on PYTHONPATH (see deploy/k8s/bot.yaml)
USER 10001
ENTRYPOINT ["python", "bot.py"]

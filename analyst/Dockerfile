# The match analyst: docker build -t futmorning-analyst analyst/
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY match_analyst ./match_analyst

USER 10001
EXPOSE 8000
CMD ["python", "-m", "match_analyst.app"]

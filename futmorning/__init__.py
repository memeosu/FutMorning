"""FutMorning: each person's overnight football, in Telegram by breakfast.

The modules, in the order a run uses them:
  config      timings, limits and settings.json
  store       the Cloudflare Worker's API: users and what was sent
  schedule    morning windows
  matches     the followed teams' matches (primary, backup)
  delivery    builds each match once and sends it to its followers
  report      text report and captions
  highlights  official highlights on YouTube
  telegram    sending (video shrinks videos to fit)
  pictures    the /next and /table pictures (render draws every image)
  cli         the command line behind bot.py
"""

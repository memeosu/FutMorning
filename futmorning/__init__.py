"""FutMorning: each person's football matches, in Telegram as soon as they're over.

The modules, in the order a run uses them:
  config      timings, limits and settings.json
  store       the Cloudflare Worker's API: users and what was sent
  schedule    which matches are due now (and the optional time window)
  matches     the followed teams' matches (primary, backup)
  delivery    builds each match once and sends it to its followers
  report      text report and captions
  highlights  official highlights on YouTube
  history     every finished match, saved for the season context, MCP and status figures
  context     the line under a report: runs of results, most xG in a while
  privacy     keeps chat ids out of the public logs
  telegram    sending (video shrinks videos to fit)
  pictures    the /next and /table pictures (render draws every image)
  cli         the command line behind bot.py
"""

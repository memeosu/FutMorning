"""The private video sources module (sources.py), if there is one.

It isn't in the repo: the workflow writes it from the VIDEO_SOURCES secret (see
README). bot.py hands it the bot module with sources.setup() before the run.
"""
try:
    import sources
except ImportError:
    sources = None

"""FutMorning's match analyst: a LangGraph agent that explains why a match went the way it
did, served over REST (app.py) for the bot to call.

  schema   what the bot sends (a match's stats and events) and what comes back
  tools    the research tools: stats lookup, xG timeline, head-to-head, events, ratings
  graph    the agent: brief -> analyst <-> tools -> finalize
  app      the FastAPI service
"""

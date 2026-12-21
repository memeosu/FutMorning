"""A scripted chat model and a sample match, so nothing here calls a real model."""
import pytest
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult

from match_analyst.schema import Match

REAL, BARCA = 8633, 8634


class ScriptedModel(BaseChatModel):
    """Answers with the given AIMessages in order, and keeps what it was sent and bound."""
    replies: list
    seen: list = []
    tools: list = []

    @property
    def _llm_type(self):
        return "scripted"

    def bind_tools(self, tools, **kw):
        self.tools = list(tools)
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kw):
        self.seen.append(list(messages))
        if not self.replies:
            raise AssertionError("the model was called more times than scripted")
        return ChatResult(generations=[ChatGeneration(message=self.replies.pop(0))])


def call(name, args=None, i=0):
    return {"name": name, "args": args or {}, "id": f"toolu_{name}_{i}", "type": "tool_call"}


def asks(*calls):
    return AIMessage(content="", tool_calls=list(calls))


SUBMIT = {"headline": "Barcelona won the middle after the break",
          "points": ["Madrid won 58% of duels before half-time and 41% after.",
                     "Barcelona's xG after the hour was 1.31 to Madrid's 0.12.",
                     "Pedri (8.4) ran the second half."],
          "verdict": "Barcelona took the midfield and the game with it."}


@pytest.fixture
def model():
    def make(*replies):
        return ScriptedModel(replies=list(replies), seen=[], tools=[])
    return make


def stats(rows):
    return [{"key": k, "title": t, "home": str(h), "away": str(a)} for k, t, h, a in rows]


@pytest.fixture
def match():
    """Real Madrid 1-2 Barcelona: Madrid on top early, Barcelona after the break."""
    return Match.model_validate({
        "match_id": "4002", "league": "LaLiga", "round": "Round 14", "kickoff": "2026-11-29T20:00:00+00:00",
        "status": "FT",
        "home": {"id": REAL, "name": "Real Madrid", "score": 1, "formation": "4-3-3"},
        "away": {"id": BARCA, "name": "Barcelona", "score": 2, "formation": "4-2-3-1"},
        "events": [
            {"kind": "goal", "minute": "21'", "side": "home", "player": "Vinícius Júnior", "detail": "assist Bellingham"},
            {"kind": "sub", "minute": "46'", "side": "away", "player": "Pedri", "detail": "for Gavi"},
            {"kind": "goal", "minute": "64'", "side": "away", "player": "Raphinha"},
            {"kind": "red", "minute": "70'", "side": "home", "player": "Fede Valverde", "detail": "second yellow"},
            {"kind": "goal", "minute": "90+3'", "side": "away", "player": "Lewandowski", "detail": "penalty"},
        ],
        "stats": {
            "All": stats([("BallPossesion", "Ball possession", "44%", "56%"), ("expected_goals", "Expected goals (xG)", "0.93", "1.88"),
                          ("total_shots", "Total shots", 9, 15), ("duel_won", "Duels won", 48, 55),
                          ("accurate_passes", "Accurate passes", "390 (84%)", "512 (89%)")]),
            "FirstHalf": stats([("BallPossesion", "Ball possession", "52%", "48%"), ("duel_won", "Duels won", 29, 21)]),
            "SecondHalf": stats([("BallPossesion", "Ball possession", "36%", "64%"), ("duel_won", "Duels won", 19, 34)]),
        },
        "shots": [
            {"minute": 9, "side": "home", "xg": 0.08, "result": "Miss", "player": "Mbappé", "situation": "OpenPlay"},
            {"minute": 21, "side": "home", "xg": 0.41, "result": "Goal", "player": "Vinícius Júnior", "situation": "OpenPlay"},
            {"minute": 33, "side": "away", "xg": 0.05, "result": "AttemptSaved", "player": "Yamal"},
            {"minute": 52, "side": "home", "xg": 0.32, "result": "AttemptSaved", "player": "Bellingham"},
            {"minute": 64, "side": "away", "xg": 0.36, "result": "Goal", "player": "Raphinha", "situation": "OpenPlay"},
            {"minute": 80, "side": "away", "xg": 0.71, "result": "Post", "player": "Lewandowski"},
            {"minute": 93, "side": "away", "xg": 0.76, "result": "Goal", "player": "Lewandowski", "situation": "Penalty"},
        ],
        "head_to_head": [
            {"date": "2026-04-12T19:00:00Z", "home": "Barcelona", "away": "Real Madrid", "score": "2 - 2", "competition": "LaLiga"},
            {"date": "2025-10-26T15:15:00Z", "home": "Real Madrid", "away": "Barcelona", "score": "2 - 1", "competition": "LaLiga"},
            {"date": "2025-05-11T14:15:00Z", "home": "Barcelona", "away": "Real Madrid", "score": "4 - 3", "competition": "LaLiga"},
            {"date": "2025-01-12T19:00:00Z", "home": "Real Madrid", "away": "Barcelona", "score": "postponed"},
        ],
        "ratings": {"home": [["Vinícius Júnior", 7.6], ["Fede Valverde", 5.4]],
                    "away": [["Pedri", 8.4], ["Lewandowski", 7.9]]},
        "player_of_match": ["Pedri", 8.4],
    })

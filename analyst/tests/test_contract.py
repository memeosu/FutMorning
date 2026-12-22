"""The bot and the service agree on the request: the bot's tests produce
tests/fixtures/analysis_request.json from a real match, and the service must read it."""
import json
from pathlib import Path

from conftest import REAL, SUBMIT, asks, call

from match_analyst.graph import analyse, build_graph
from match_analyst.schema import AnalysisRequest

FIXTURE = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "analysis_request.json"


async def test_the_bots_request_is_read_and_analysed(model):
    req = AnalysisRequest.model_validate(json.loads(FIXTURE.read_text(encoding="utf-8")))
    m = req.match
    assert req.focus_team_id == REAL and m.home.name == "Real Madrid" and m.home.formation == "4-3-3"
    assert {e.kind for e in m.events} == {"goal", "miss", "red", "var", "sub"}
    assert set(m.stats) == {"All", "FirstHalf"} and m.shots and m.head_to_head and m.player_of_match
    llm = model(asks(call("xg_timeline", {}), call("stats_lookup", {"period": "FirstHalf"}, 1)),
                asks(call("submit_analysis", {**SUBMIT, "points": ["Madrid had the chances.", "Barcelona didn't."]})))
    out = await analyse(build_graph(llm), m, req.focus_team_id)
    assert out.tool_calls == 2 and out.result.headline == SUBMIT["headline"]

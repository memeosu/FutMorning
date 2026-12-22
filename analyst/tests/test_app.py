"""The REST service: auth, the answer's shape, the cache and failures."""
import pytest
from conftest import REAL, SUBMIT, asks, call
from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage

from match_analyst import app as service
from match_analyst.prices import cost_usd
from match_analyst.schema import Usage

KEY = {"Authorization": "Bearer secret"}


@pytest.fixture
def client(model):
    def make(*replies):
        llm = model(*replies)
        c = TestClient(service.create_app(llm=llm, api_key="secret", model_name="scripted"))
        c.__enter__()
        c.llm = llm
        return c
    return make


def body(match, focus=REAL):
    return {"match": match.model_dump(mode="json"), "focus_team_id": focus}


def test_an_analysis_comes_back_and_is_kept(client, match):
    c = client(asks(call("stats_lookup", {})), asks(call("submit_analysis", SUBMIT)))
    r = c.post("/v1/analyses", json=body(match), headers=KEY)
    assert r.status_code == 200
    got = r.json()
    assert got["headline"] == SUBMIT["headline"] and got["match_id"] == "4002" and got["focus_team_id"] == REAL
    assert got["model"] == "scripted" and got["tool_calls"] == 1 and got["cached"] is False
    assert got["seconds"] >= 0 and got["checks"] == {"unsupported_first": 0, "revised": False, "dropped": 0}
    assert got["usage"] == {"input_tokens": 0, "cached_tokens": 0, "output_tokens": 0, "cost_usd": None}  # no price for "scripted"
    again = c.post("/v1/analyses", json=body(match), headers=KEY).json()
    assert again["cached"] is True and again["points"] == got["points"]  # no second model call: none scripted


def test_the_key_is_required(client, match):
    c = client()
    assert c.post("/v1/analyses", json=body(match)).status_code == 401
    assert c.post("/v1/analyses", json=body(match), headers={"Authorization": "Bearer nope"}).status_code == 401
    assert c.get("/healthz").json() == {"ok": True}
    assert c.get("/readyz").json() == {"ok": True, "model": "scripted"}


def test_the_service_wont_start_without_a_key(monkeypatch):
    monkeypatch.delenv("ANALYST_API_KEY", raising=False)
    with pytest.raises(RuntimeError, match="ANALYST_API_KEY"):
        service.create_app(llm=object())


def test_bad_input_and_failed_analyses(client, match):
    c = client(AIMessage(content="", response_metadata={"stop_reason": "refusal"}))
    assert c.post("/v1/analyses", json={"match": {"match_id": "1"}}, headers=KEY).status_code == 422
    r = c.post("/v1/analyses", json=body(match), headers=KEY)
    assert r.status_code == 502 and "declined" in r.json()["detail"]


def test_a_slow_analysis_times_out(client, match, monkeypatch):
    monkeypatch.setattr(service, "TIMEOUT", 0.01)

    async def slow(*a, **kw):
        import asyncio
        await asyncio.sleep(1)
    monkeypatch.setattr(service, "analyse", slow)
    r = client().post("/v1/analyses", json=body(match), headers=KEY)
    assert r.status_code == 504


def test_the_cache_forgets_old_answers_and_stays_small():
    cache = service.Cache(ttl=60, size=2)
    for k in "abc":
        cache.put(k, k)
    assert cache.get("a") is None and cache.get("c") == "c"
    cache.ttl = -1
    assert cache.get("c") is None


def test_the_model_comes_from_the_environment(monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.setenv("DEEPSEEK_API_KEY", "test")
    llm = service.make_llm()
    assert type(llm).__name__ == "ChatDeepSeek" and llm.model_name == "deepseek-flash"
    monkeypatch.setenv("GEMINI_API_KEY", "test")  # the free one goes first
    assert service.make_llm().model_name == "gemini-3.5-flash-lite"
    monkeypatch.setenv("ANALYST_MODEL", "deepseek:deepseek-v4-pro")
    assert service.make_llm().model_name == "deepseek-v4-pro"


def test_the_cost_is_worked_out_at_peak_prices():
    usage = Usage(input_tokens=1_000_000, cached_tokens=400_000, output_tokens=100_000)
    assert cost_usd("deepseek-flash", usage) == pytest.approx(0.4 * 0.006 + 0.6 * 0.30 + 0.1 * 1.20)
    assert cost_usd("some-other-model", usage) is None

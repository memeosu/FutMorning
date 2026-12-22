"""The analyst as a small REST service.

    POST /v1/analyses   {match, focus_team_id} -> {headline, points, verdict, ...}
    GET  /healthz       the process is up (liveness)
    GET  /readyz        it has a model configured (readiness)

Every request but the health checks needs `Authorization: Bearer <ANALYST_API_KEY>`.
Each (match, side, data) is analysed once: answers are kept in memory for CACHE_TTL, and a
second request for one already being analysed waits for that one instead of paying twice.
"""
import asyncio
import hashlib
import hmac
import logging
import os
import time
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Header, HTTPException

from .graph import AnalysisFailed, analyse, build_graph
from .prices import cost_usd
from .schema import AnalysisRequest, AnalysisResponse

log = logging.getLogger("match_analyst")

CACHE_TTL = 6 * 3600
TIMEOUT = float(os.getenv("ANALYSIS_TIMEOUT", "240"))  # seconds for one analysis, tools included
DEFAULT_MODEL = "deepseek:deepseek-flash"


def make_llm():
    """The chat model, from ANALYST_MODEL as "provider:model" (LangChain's init_chat_model).
    The default is DeepSeek's; its key is DEEPSEEK_API_KEY. Another provider needs its
    LangChain package installed and its own key, and nothing else here changes."""
    from langchain.chat_models import init_chat_model

    return init_chat_model(os.getenv("ANALYST_MODEL", DEFAULT_MODEL), timeout=TIMEOUT, max_retries=2)


class Cache:
    def __init__(self, ttl=CACHE_TTL, size=500):
        self.ttl, self.size = ttl, size
        self.items, self.running = {}, {}

    def get(self, key):
        hit = self.items.get(key)
        if hit and time.monotonic() - hit[0] < self.ttl:
            return hit[1]
        self.items.pop(key, None)
        return None

    def put(self, key, value):
        if len(self.items) >= self.size:
            self.items.pop(min(self.items, key=lambda k: self.items[k][0]))
        self.items[key] = (time.monotonic(), value)


def cache_key(req: AnalysisRequest):
    data = req.match.model_dump_json().encode()
    return f"{req.match.match_id}|{req.focus_team_id}|{hashlib.sha256(data).hexdigest()[:16]}"


def create_app(llm=None, api_key=None, model_name=None):
    """llm and api_key default to make_llm() and ANALYST_API_KEY (the tests pass their own)."""
    api_key = api_key if api_key is not None else os.getenv("ANALYST_API_KEY", "")
    if not api_key:
        raise RuntimeError("ANALYST_API_KEY isn't set: the analyst won't run without a key")
    state = {}

    @asynccontextmanager
    async def lifespan(app):
        model = llm if llm is not None else make_llm()
        state["graph"] = build_graph(model)
        state["model"] = model_name or getattr(model, "model_name", None) or getattr(model, "model", type(model).__name__)
        state["cache"] = Cache()
        yield
        state.clear()

    app = FastAPI(title="FutMorning match analyst", version="1.0", lifespan=lifespan)

    def authorised(authorization: str = Header("")):
        token = authorization.removeprefix("Bearer ").strip()
        if not hmac.compare_digest(token.encode(), api_key.encode()):
            raise HTTPException(401, "bad or missing API key")

    @app.get("/healthz")
    async def healthz():
        return {"ok": True}

    @app.get("/readyz")
    async def readyz():
        if "graph" not in state:
            raise HTTPException(503, "starting")
        return {"ok": True, "model": state["model"]}

    @app.post("/v1/analyses", response_model=AnalysisResponse, dependencies=[Depends(authorised)])
    async def create_analysis(req: AnalysisRequest):
        cache, key = state["cache"], cache_key(req)
        if (hit := cache.get(key)) is not None:
            return hit.model_copy(update={"cached": True})
        if key not in cache.running:  # the same match asked for twice at once: one analysis
            cache.running[key] = asyncio.ensure_future(run(req))
        task = cache.running[key]
        try:
            resp = await asyncio.shield(task)
        except asyncio.TimeoutError:
            raise HTTPException(504, f"the analysis took longer than {TIMEOUT:.0f} s") from None
        except AnalysisFailed as e:
            raise HTTPException(502, str(e)) from None
        finally:
            if task.done():
                cache.running.pop(key, None)
        cache.put(key, resp)
        return resp

    async def run(req: AnalysisRequest):
        started = time.monotonic()
        out = await asyncio.wait_for(analyse(state["graph"], req.match, req.focus_team_id), TIMEOUT)
        seconds = round(time.monotonic() - started, 1)
        usage = out.usage.model_copy(update={"cost_usd": cost_usd(state["model"], out.usage)})
        log.info("analysed %s for %s: %d tool calls, %.1f s, %d numbers sent back, %d points dropped", req.match.match_id,
                 req.focus_team_id, out.tool_calls, seconds, out.checks.unsupported_first, out.checks.dropped)
        return AnalysisResponse(**out.result.model_dump(), match_id=req.match.match_id, focus_team_id=req.focus_team_id,
                                model=state["model"], tool_calls=out.tool_calls, seconds=seconds, usage=usage, checks=out.checks)

    return app


def main():
    import uvicorn

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    uvicorn.run(create_app(), host="0.0.0.0", port=int(os.getenv("PORT", "8000")), proxy_headers=True)


if __name__ == "__main__":
    main()

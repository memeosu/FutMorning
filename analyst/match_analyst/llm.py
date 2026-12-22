"""The chat model, from its name: "gemini:<model>" for Google's, or any LangChain "provider:model".

Gemini is used through Google's OpenAI-compatible API, with the client DeepSeek's already brings.
Two things need care on its free plan: it allows 15 requests a minute, so calls are spaced out,
and it signs each tool call and refuses the next request unless the signature is sent back.
"""
import os

from langchain_core.messages import AIMessage
from langchain_core.rate_limiters import InMemoryRateLimiter
from langchain_openai import ChatOpenAI

GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/openai/"
PER_MINUTE = 12  # under the limit of 15, as /ask has the same key
REQUEST_TIMEOUT = 60  # seconds: replies take a few; at busy times one can hang, and trying again is quicker


class GeminiChat(ChatOpenAI):
    """ChatOpenAI that keeps each tool call's extra_content (the signature) and sends it back."""

    def _create_chat_result(self, response, generation_info=None):
        out = super()._create_chat_result(response, generation_info)
        raw = response if isinstance(response, dict) else response.model_dump(warnings=False)
        for gen, choice in zip(out.generations, raw["choices"]):
            extra = {c["id"]: c["extra_content"] for c in choice["message"].get("tool_calls") or [] if c.get("extra_content")}
            if extra:
                gen.message.additional_kwargs["extra_content"] = extra
        return out

    def _get_request_payload(self, input_, *, stop=None, **kwargs):
        payload = super()._get_request_payload(input_, stop=stop, **kwargs)
        extra = {}
        for m in self._convert_input(input_).to_messages():
            if isinstance(m, AIMessage):
                extra.update(m.additional_kwargs.get("extra_content") or {})
        for m in payload["messages"]:
            for c in m.get("tool_calls") or []:
                if c.get("id") in extra:
                    c["extra_content"] = extra[c["id"]]
        return payload


def chat_model(name, timeout=240, max_retries=4):
    provider, _, model = name.partition(":")
    if provider == "gemini":
        return GeminiChat(model=model, base_url=GEMINI_URL, api_key=os.environ["GEMINI_API_KEY"],
                          timeout=min(timeout, REQUEST_TIMEOUT),
                          max_retries=max_retries, use_responses_api=False,
                          rate_limiter=InMemoryRateLimiter(requests_per_second=PER_MINUTE / 60, max_bucket_size=3))
    from langchain.chat_models import init_chat_model
    return init_chat_model(name, timeout=timeout, max_retries=max_retries)

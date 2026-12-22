"""The Gemini client: tool-call signatures are kept and sent back."""
from langchain_core.messages import HumanMessage, ToolMessage

from match_analyst.llm import GeminiChat, chat_model


def test_a_tool_calls_signature_goes_back_with_it(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test")
    llm = chat_model("gemini:gemini-3.5-flash-lite")
    assert isinstance(llm, GeminiChat) and llm.rate_limiter
    signature = {"google": {"thought_signature": "sig"}}
    reply = llm._create_chat_result({"model": "m", "choices": [{"finish_reason": "tool_calls", "message": {
        "role": "assistant", "content": None, "tool_calls": [
            {"id": "a", "type": "function", "function": {"name": "stats_lookup", "arguments": "{}"}, "extra_content": signature},
            {"id": "b", "type": "function", "function": {"name": "stats_lookup", "arguments": "{}"}}]}}]}).generations[0].message
    sent = llm._get_request_payload([HumanMessage("hi"), reply, ToolMessage("x", tool_call_id="a"), ToolMessage("y", tool_call_id="b")])
    calls = sent["messages"][1]["tool_calls"]
    assert calls[0]["extra_content"] == signature and "extra_content" not in calls[1]

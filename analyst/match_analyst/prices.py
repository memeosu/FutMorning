"""What an analysis cost, from its tokens.

DeepSeek charges half as much off-peak. These are the peak prices (read 22 December 2026 from
api-docs.deepseek.com/quick_start/pricing), so the cost given is the most it can have been.
"""
from .schema import Usage

# US$ per million tokens: (input from the cache, other input, output)
PRICES = {
    "deepseek-flash": (0.006, 0.30, 1.20),
    "deepseek-v4-pro": (0.044, 1.32, 3.96),
    "gemini-3.5-flash-lite": (0, 0, 0),   # on the free plan; $0.03, $0.30 and $2.50 on the paid one
}


def cost_usd(model, usage: Usage):
    price = PRICES.get(model)
    if not price:
        return None
    cached, fresh, out = price
    return round((usage.cached_tokens * cached + (usage.input_tokens - usage.cached_tokens) * fresh
                  + usage.output_tokens * out) / 1e6, 6)

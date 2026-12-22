"""Checks that every number in a breakdown appears in what the model was shown.

It is plain text matching, no model involved. The rules (the Worker has the same ones; both
are tested on tests/fixtures/grounding_cases.json, so change that file with them):

- A percentage ("58%", "58 per cent") needs a percentage in the evidence.
- A decimal ("1.31") needs a decimal in the evidence.
- An integer needs an integer, or a percentage of that size ("56-44 possession").
- A percentage or decimal may be a rounding of the evidence to the precision written:
  1.88 supports 1.9, not 1.8.
- Scorelines, formations, ranges and 45+2 are read as their separate integers.
- A date in the evidence (2026-11-29) counts for its year only, not as an 11 and a 29.
- Always allowed: 45 and 90 followed by "minute", the "10" in "out of 10", and "10 men"
  when the evidence has a red card.

Numbers written as words aren't checked, and neither is what a number is said to be: "9 shots"
passes if the evidence has a 9 anywhere.
"""
import re

# not glued to a letter or a longer number before it (U21, 1.2.3); a % or "per cent" makes it a percentage
NUMBER = re.compile(r"(?<![A-Za-z0-9_.])(\d+(?:\.\d+)?)(\s?%|\s(?:per\s?cent)\b)?", re.I)
ALLOWED = re.compile(r"\b(?:45|90)(?:th)?[\s-]minutes?\b|\bout of 10\b", re.I)
TEN_MEN = re.compile(r"\b10(?:\s|-)(?:men|man|players)\b", re.I)
RED = re.compile(r"\bred\b", re.I)
DATE = re.compile(r"\b(\d{4})-\d{2}-\d{2}\b")


def numbers(text):
    """[(as written, kind, value, decimals)], kind being "percent", "decimal" or "integer"."""
    out = []
    for hit in NUMBER.finditer(text):
        digits, pct = hit.group(1), hit.group(2)
        decimals = len(digits.split(".")[1]) if "." in digits else 0
        kind = "percent" if pct else "decimal" if decimals else "integer"
        out.append((digits + "%" if pct else digits, kind, float(digits), decimals))
    return out


class Evidence:
    def __init__(self, texts):
        self.percent, self.decimal, self.integer = set(), set(), set()
        for text in texts:
            for _, kind, value, _ in numbers(DATE.sub(r"\1", text)):
                getattr(self, kind).add(value)
        self.red = any(RED.search(t) for t in texts)

    def supports(self, kind, value, decimals):
        if kind == "integer":
            return value in self.integer or value in self.percent
        half = 0.5 * 10 ** -decimals + 1e-9
        return any(abs(value - known) <= half for known in getattr(self, kind))

    def unsupported(self, text):
        """The numbers in `text` that the evidence doesn't have, as written, each once."""
        text = ALLOWED.sub(" ", text)
        if self.red:
            text = TEN_MEN.sub(" ", text)
        bad = [written for written, *n in numbers(text) if not self.supports(*n)]
        return list(dict.fromkeys(bad))

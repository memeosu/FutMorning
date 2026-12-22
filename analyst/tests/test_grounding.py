"""The number check, on the cases the Worker's copy of the rules is tested on too."""
import json
from pathlib import Path

import pytest

from match_analyst.grounding import Evidence

CASES = json.loads((Path(__file__).parents[2] / "tests" / "fixtures" / "grounding_cases.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", CASES, ids=lambda c: c["name"])
def test_shared_cases(case):
    assert Evidence(case["evidence"]).unsupported(case["text"]) == case["unsupported"]

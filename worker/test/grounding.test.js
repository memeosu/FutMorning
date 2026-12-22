// The number check, on the cases the analyst's Python version is tested on too.
import assert from "node:assert/strict";
import { test } from "node:test";
import { unsupported } from "../src/grounding.ts";
import { fixture } from "./helpers.js";

for (const c of fixture("grounding_cases.json")) {
  test(`number check: ${c.name}`, () => assert.deepEqual(unsupported(c.text, c.evidence), c.unsupported));
}

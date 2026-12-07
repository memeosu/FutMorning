import assert from "node:assert/strict";
import { test } from "node:test";
import { _test } from "../src/index.js";

test("time zones from city names, aliases and zone ids", () => {
  assert.equal(_test.findTimezone("London"), "Europe/London");
  assert.equal(_test.findTimezone("kuala lumpur"), "Asia/Kuala_Lumpur");
  assert.equal(_test.findTimezone("SG"), "Asia/Singapore");
  assert.equal(_test.findTimezone("america/new_york"), "America/New_York");
  assert.equal(_test.findTimezone("Atlantis"), null);
});

test("short names for the text tables", () => {
  assert.equal(_test.shortName("Manchester United"), "Man Utd");
  assert.equal(_test.shortName("Girona FC"), "Girona");
  assert.equal(_test.shortName("Deportivo Alavés"), "Alavés");
  assert.equal(_test.shortName("Borussia Mönchengladbach"), "Borussia Mön.");
});

test("start of the local day", () => {
  const ms = Date.parse("2026-11-29T20:30:15.500Z"); // 04:30 on the 30th in Singapore
  assert.equal(new Date(_test.startOfDay(ms, "Asia/Singapore")).toISOString(), "2026-11-29T16:00:00.000Z");
  assert.equal(new Date(_test.startOfDay(ms, "Europe/London")).toISOString(), "2026-11-29T00:00:00.000Z");
});

test("jsonAt cuts one object out of a page, strings with brackets included", () => {
  const page = `<script>{"props":{"pageProps":{"x":1,"header":{"teams":[{"name":"A \\"}[\\" B"}],"n":2},"after":3}}}</script>`;
  assert.deepEqual(_test.jsonAt(page, "header"), { teams: [{ name: 'A "}[" B' }], n: 2 });
  assert.equal(_test.jsonAt(page, "missing"), undefined);
  assert.equal(_test.jsonAt(page, "x"), undefined); // not an object or array
});

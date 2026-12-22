// The picture fingerprints must equal bot.py's: tests/test_pictures.py checks the same golden file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { _test } from "../src/index.ts";
import { fixture } from "./helpers.js";

const team = fixture("primary_team_8633.json");
const golden = fixture("primary_team_8633.sigs.json");
const now = Date.parse(golden.now);

test("/next fingerprint matches bot.py", () => {
  assert.equal(_test.nextSig({ tz: golden.tz }, [team], now), golden.next);
});

test("table fingerprints match bot.py", () => {
  const tables = _test.teamTables(team, golden.team, now).map((t) => ({ key: t.key, sig: _test.tableSig(t.key, t.rows) }));
  assert.deepEqual(tables, golden.tables);
});

test("a finished competition drops out of /table", () => {
  assert.deepEqual(_test.teamTables(team, 8633, now).map((t) => t.name), ["LaLiga", "Champions League · League phase"]);
});

test("match keys are the ones bot.py writes", () => {
  assert.equal(_test.matchKey(Date.parse("2026-11-29T20:00:00Z"), 4002), "20261129T2000-4002");
});

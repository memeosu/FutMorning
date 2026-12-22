# How good is the analyst?

Two questions: do the numbers it writes come from the match data, and is what it says about them true? The first is answered on 64 matches. The second only has a small sample, because the API account ran low partway through.

## Result

The default is `gemini-3.5-flash-lite` on Google's free plan, with `deepseek-flash` as the paid alternative. On the same 64 matches Gemini got no number wrong that the check can see either, for $0, but it writes less, uses about a third as many numbers, and takes about twice as long.

| | gemini-3.5-flash-lite | deepseek-flash |
|---|---|---|
| Breakdowns delivered | 63 of 64 | 64 of 64 |
| Points / numbers written | 234 / 642 | 314 / 2,296 |
| Not in the data, first submission | 1 (0.16%) | 4 (0.17%) |
| Not in the data, final | 0 | 0 |
| Seconds, median (p95) | 35 (130) | 16 (25) |
| Cost, median | $0 | $0.0037 |
| Points fully right, second read (same 5 matches) | 16 of 19 | 20 of 25 |

- Gemini's times include waiting: the client keeps to 12 requests a minute (the free plan's limit is about 15), and four matches ran at once.
- The one failure was an empty reply. `graph.py` now asks once more when that happens, a fix made because of this match, so the failure still counts.
- 16 of 19 against 20 of 25 is too few to call either better. The flawed Gemini points were a goal count tied to a big chance that was missed, a half's pressure described as rising when touches in the box fell, and a "defensive shape" nothing in the data shows.
- On the same day `gemini-3.1-flash-lite` and Gemma 4 answered too few plain requests to test (overloaded, or hanging for up to a minute).

Between the two DeepSeek models, on the 12 matches both models finished, it was about 9 times faster and 8 times cheaper, and a small second read found the same share of flawed points in each.

| | deepseek-flash | deepseek-flash | deepseek-v4-pro |
|---|---|---|---|
| Matches | all 64 | the same 12 | the same 12 |
| Numbers written | 2,296 | 449 | 353 |
| Not in the data, first submission | 4 (0.17%) | 0 | 0 |
| Not in the data, final | 0 | 0 | 0 |
| Sent back / points dropped | 4 / 0 | 0 / 0 | 0 / 0 |
| Seconds, median (p95) | 16 (25) | 13 (23) | 108 (220) |
| Cost, median (p95) | $0.0037 ($0.0056) | $0.0029 ($0.0050) | $0.0233 ($0.0536) |
| Tool calls, median (p95) | 8 (10) | 8 (10) | 6 (44) |
| Points fully right, second read | | 20 of 25 | 20 of 25 |

Costs use DeepSeek's peak prices. With 12 matches, p95 is simply the worst one. The second read covers 5 of the 12.

Failures: none in flash's 64. The pro model had one in 13: the API refused the conversation because a tool call had no answer. The likely cause is a call whose JSON couldn't be read. `graph.py` now answers those, a fix made because of this test match and not re-run on it, so the failure still counts. Another 12 pro matches were stopped by the account's rate limit. They say nothing about the model and are left out; the other 39 never finished.

## Method

- **Matches.** `matches.json` lists 72 recent matches from 14 clubs' fixtures. The first 8 were for trying changes, and the prompt and point length were changed on them. The other 64 are the test. Only match ids and totals are committed; the match data and the breakdowns aren't.
- **Number check.** `match_analyst/grounding.py` looks for every number in what the tools returned. "First" is before anything was sent back, "final" is what a reader would get.
- **Altered numbers.** Real mistakes are too rare to test the check with, so each number in the final breakdowns was changed by up to a quarter, one at a time, to see whether the check noticed.
- **Second read.** A language model, not a person, compared 69 points (5 matches, three models) with the full match data. "Fully right" means no detail was wrong or unfounded. It could see which model wrote what.
- **Judge.** `run.py judge` has `deepseek-v4-pro` label every point. It ran out of budget after 4 flash matches (20 points, 15 of them from the matches used for trying changes): 18 supported, 2 partly. The second reader, who could see the judge's labels, agreed with 19 of the 20. That is too few to rank the models, so no judge score is in the table.

## What the check misses

| Altered numbers noticed | deepseek-flash | deepseek-v4-pro | gemini-3.5-flash-lite |
|---|---|---|---|
| Decimals (xG, ratings) | 538 of 686 (78%) | 107 of 135 (79%) | 186 of 233 (80%) |
| Percentages | 102 of 141 (72%) | 15 of 21 (71%) | 40 of 56 (71%) |
| Whole numbers | 310 of 1,302 (24%) | 48 of 184 (26%) | 102 of 322 (32%) |

A small whole number is nearly always somewhere in the data, so **a wrong one usually gets through**.

The check also can't see a real number given the wrong meaning, and that is the more common mistake. All 13 flawed points in the second read had passed it. Examples: a half-time score of 2-2 that was 1-2 (flash), and a chance credited to a player who didn't take it (pro).

The 4 numbers it flagged in flash's, all minutes, were indeed absent from the data. Three were worked out from other figures and one was a loose round number. One of them looks a minute off. Four is every flag there was in the DeepSeek runs, so how often it flags wrongly is not well measured.

## Limits

- The model comparison rests on 12 matches, and the quality comparison on 5. It supports "no visible gain from the slower model", not "equally good".
- Pro's times include waits caused by the rate limit, so they may overstate it. In the 8 earlier tries, before the limit, it took 75 to 188 seconds against flash's 11 to 28.
- Nobody has checked the labels by hand.
- The whole eval cost about $1.35, of which about $0.44 is an estimate for calls that were cut off.

## Run it again

```bash
python analyst/eval/matches.py                      # fetch the matches in matches.json
python analyst/eval/run.py run gemini-3.5-flash-lite test  # free, about 25 minutes
python analyst/eval/run.py run deepseek-flash test  # costs about $0.25; the pro model about $1.50
python analyst/eval/run.py judge deepseek-flash test
python analyst/eval/run.py plant test
python analyst/eval/run.py report test
```

`run` and `judge` skip what is already done, so they can be stopped and carried on. The totals behind the tables are in `results/`.

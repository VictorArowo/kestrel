# How Kestrel decides whether an idea is worth pursuing

A backtest answers "would this have made money?" That's the wrong question. Try enough rules on
the same history and some will have made money by luck. Kestrel asks something harder: does the
idea still work on data nobody looked at while building it, by more than luck would explain, and
by more than simply holding the same things?

## The protocol

1. **The first backtest fixes the dates.** The server splits the span you asked for in two. The
   last part is locked for the final test: a fifth of the span, or a year if that's longer, but
   never more than 40%. Everything before it is the research period.
2. **Research stays inside the research period.** Every tool the agent has, including the one that
   reports market conditions, stops where research ends. The server cuts the dates off, so asking
   for later ones doesn't help.
3. **Every variant is counted.** Each distinct strategy and period is one trial, including every
   combination in a parameter grid. Running the same thing twice counts once.
4. **Tuning is walk-forward.** Each fold picks parameters on one stretch of the past and is scored
   on the next. The scored stretches are joined into one curve, charged for switching. That curve is what
   tuning is worth. The grid of scores is shown too, to see whether a broad area works or one lucky cell.
5. **The final test happens once.** `run_final_test` takes one strategy that has already been
   backtested, pins it by hash and opens the window. The result is permanent. Later versions in the same conversation can be
   built, but they're marked "final test already used" and never get a verdict.
6. **Fixed rules turn the result into a verdict.** The code decides. The agent reports it word for
   word.

Research and final-test numbers are always shown apart. No page shows one figure covering both.

## The verdict

**Worth pursuing** needs every one of these to pass:

| Check | Passes when |
|---|---|
| Beats the market in the final test | Higher return *and* higher Sharpe than SPY (Bitcoin for an all-crypto list) |
| Beats its own symbols held equally in the final test | The same, against an equal-weight mix of its own symbols, rebalanced monthly at the same costs |
| Works across the research period | Beat equal weight in at least 60% of roughly yearly stretches. If the strategy came out of a parameter search, the walk-forward result must also beat equal weight on return and Sharpe, and in at least half its folds |
| Better than luck | The research Sharpe, and the Sharpe of its lead over the harder benchmark, are both above what the best of that many skill-less tries would be expected to show |
| The lead is large next to its uncertainty | At least 95% one-sided confidence of beating the harder benchmark in research, and 80% in the final test |
| Enough trades | At least 30 in research and 5 in the final test. A round trip counts once however many sales it took; positions still open count too |
| Long enough | The final test covers at least 360 days |

**Not worth pursuing** needs evidence against the idea in both periods: it trailed the same
benchmark on both return and Sharpe in research and again in the final test, or lost money in
both, or never traded.

**Not proven** is everything else, and it's where most ideas belong. It doesn't mean the idea is
bad. It means this much data can't tell.

"The harder benchmark" is whichever of the two returned more over the period.

### Why so strict?

A year of daily returns measures a Sharpe ratio to within about ±2. Two years, ±1.4. So a final
test can rule out a bad idea far more easily than it can confirm a good one, and a verdict that
said "worth pursuing" after one good year would mostly be reporting luck.

A strategy that takes less risk for less return won't pass, even with a better Sharpe. That's a
real achievement, but it isn't a clear win over holding, so it lands on "not proven".

## Does it work?

`crates/core/tests/protocol.rs` sends a simulated researcher through the whole protocol on made-up
prices: ten years, four stocks that follow a market and also move on their own. One researcher
writes down a single momentum rule and tests it. The other tunes three ideas over 50 combinations
and takes the best-looking one. The thresholds were chosen before measuring.

| World | Researcher | Runs | "Worth pursuing" | 95% interval |
|---|---|---:|---:|---|
| No edge, flat market | one rule | 2,000 | 0.4% | 0.2% to 0.8% |
| No edge, rising market | one rule | 2,000 | 0.4% | 0.2% to 0.8% |
| No edge, flat market | tunes 50 | 300 | 0% | 0% to 1.3% |
| No edge, rising market | tunes 50 | 300 | 0% | 0% to 1.3% |
| Weak edge | tunes 50 | 100 | 2% | 0.6% to 7% |
| Clear edge | tunes 50 | 100 | 51% | 41% to 61% |
| Clear edge | one rule | 200 | 57% | 50% to 64% |
| Strong edge | tunes 50 | 200 | 80.5% | 75% to 85% |

"Clear" means the strategy's lead over its benchmark has a true Sharpe near 1, which is better than
most professional funds manage. "Strong" is above 2. So noise almost never passes, a clear edge
passes about half the time, and a weak edge almost never does. A small real edge will usually read
as "not proven", and that's the price of not being fooled.

These prices are simpler than real ones: no crashes, no changing volatility, no delistings. Take
the rates as a check that the machinery works, not as the error rate on real markets.

## What it can't protect against

- **The model has read the news.** The AI knows roughly how markets went, final window included.
  Hand-picked lists of famous companies carry the same knowledge. The equal-weight benchmark, the
  random-pick comparison and the hindsight warning help, but they don't remove it. Paper trading,
  on days that haven't happened yet, does.
- **New conversations.** Each one gets its own final test. Kestrel counts how many earlier final
  tests used much the same symbols (60% in common) and dates (half the window), and shows the
  count. It doesn't stop you.
- **Trials outside Kestrel** aren't counted.
- **The luck calculation assumes independent tries and independent days.** Variants of one idea
  resemble each other, so the bar is a little high. Real returns cluster, so the error bars are a
  little narrow.
- **Survivors.** Symbols that were delisted before today are mostly missing from the catalog.

## How the backtest itself behaves

- Decisions use each day's close and fill at the next open, with 5 bps slippage and 25 bps crypto
  fees.
- The order symbols are listed in never matters. When a rule's buys need more cash than there is,
  they're all scaled down equally. When there are more candidates than `max_positions` allows,
  `rank_by` decides, then alphabetical order.
- A sale and the purchase it pays for travel together. In a portfolio of stocks and crypto, a coin
  bought with a stock's proceeds waits for Monday's open.
- Rules can't compare a stock's price or volume with a fixed number. Past prices are adjusted for
  later splits, so "under $10" would pick the stocks that went on to split.
- An indicator that doesn't have enough history yet is unknown, and so is `not` of it.
- When a held symbol's data ends, it's sold at the last close less 10% (`delist_haircut_pct`). The
  data doesn't say whether it was bought out or went bust.
- Every result carries the strategy's hash, the engine's version, a hash of the bars and the full
  configuration, so a stored result can be checked against a rerun.

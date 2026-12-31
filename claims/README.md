# Does it still work? Fifteen famous strategies

Each of these was published, or was common knowledge, before the period it's tested on. So its author
couldn't have fitted it to these days, and the whole period is a fair test. No part of it is tuned.

**This page, the rules in [claims.json](claims.json) and the pass marks were committed before any
result of this test was seen.** The git history shows it.

The results came later. They're [on the site](https://kestrel.victorarowo.com/claims), and in
[web/src/data/claims.json](../web/src/data/claims.json).

## The test

- **Rules** are the published ones. Where Kestrel can't match them exactly, `differences` says how.
- **Period:** from February 2017, or the first month after publication if that's later, to 30 December
  2026. The data starts in 2016 and several rules need a year of history first. Bitcoin starts in
  August 2021.
- **Compared with** simply holding the S&P 500 (SPY), or Bitcoin for the Bitcoin claim.
- **Costs:** 5 bps slippage on every trade, and 25 bps in fees for crypto.
- **Idle cash earns the Treasury bill return** (the fund BIL). Many of these rules spend time in cash,
  and paying nothing on it would be unfair to them.

## The verdict

The question isn't whether a strategy made money. In a rising market, nearly everything does. It's
whether it added anything beyond the market exposure it took. That's its *alpha*: the return left over
after a regression on the benchmark, both measured above Treasury bills, with errors that allow for
correlation from day to day.

| Verdict | When |
|---|---|
| **Held up** | Alpha above zero with 95% one-sided confidence, *and* a better Sharpe ratio than the benchmark, *and* at least 40 buys and sells |
| **Fell short** | Lower return, *and* a lower Sharpe ratio, *and* alpha at or below zero |
| **Can't tell** | Everything else |

With fifteen claims and no real edges, about one would pass at 95% by luck. So the summary also says
which survive Holm's correction for fifteen tries.

A strategy that trades once or twice a year can't earn "held up" in this period, whatever it returns.
Ten summers aren't enough to prove anything about summer.

One robustness check was also fixed in advance: every claim is run again with no trading costs, to
show whether costs decide the answer.

## What this can't show

- **Ten years is short.** Only a large edge can be told from luck in that time.
- **One period.** It was mostly a strong market for US stocks, which is hard on anything that ever
  leaves them.
- **Trades happen at the next open.** Short-term rules written for the closing price may lose some of
  their edge to that wait.

## Left out

These can't be expressed exactly in Kestrel's rules, and an approximation wouldn't be a fair test:

- **Turtle trading:** needs futures, short selling and volatility-sized positions.
- **Risk parity, the All Weather portfolio and Hedgefundie's 55/45 mix:** need unequal weights.
- **Volatility targeting:** needs a position size that changes every day.
- **Stock-picking factors** such as value, or momentum across hundreds of stocks: need every stock that
  existed at the time, including the ones since delisted.

## Results, added after the run

**None of the fifteen held up.** Six fell short and nine can't be told apart from luck. None comes near
passing Holm's correction, and trading for free changes no verdict.

- Thirteen earned less than holding. Sector momentum earned slightly more, and Leverage for the Long Run
  matched it.
- Fourteen had a lower Sharpe ratio than holding.
- Nine had a worst fall at least ten points smaller. That's what most of these really sell. The golden
  cross, dual momentum and sell in May didn't deliver even that: each fell 34%, the same as holding.

Nine of the fifteen were also rebuilt in a separate Python script that shares no code with Kestrel.
Return, Sharpe ratio, worst fall, alpha and beta matched to every digit shown.

## Run it

```sh
cargo run --release -p kestrel-server -- claims --check   # validate the rules and data, no results
cargo run --release -p kestrel-server -- claims --json web/src/data/claims.json
```

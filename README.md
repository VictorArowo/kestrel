# Kestrel

**Find out whether a trading idea is worth pursuing.**

Describe the idea in plain English. An AI agent turns it into rules and researches them on years of
daily prices, but the most recent stretch stays locked. Each idea gets one look at it, and fixed
rules, not the AI, give the verdict.

> **Buy Bitcoin at a new 50-day high, sell below its 20-day average**
>
> **Not proven.** It failed 4 of 7 checks. The data doesn't show an edge, and doesn't rule one out.
>
> | | |
> |---|---|
> | ✓ Beats holding Bitcoin on data nobody had looked at | −3.6%, against −23.2% |
> | ✗ Works across the research period | ahead in 2 of 4 stretches |
> | ✗ Better than luck would manage in 4 tries | its lead over Bitcoin had a Sharpe of −0.47; luck alone would show 0.52 |
> | ✗ The lead is large next to its uncertainty | 16% confidence in research; needs 95% |
> | ✗ Enough trades to judge | 23 in research; needs 30 |

A chart would have shown a strategy that lost 4% while Bitcoin lost 23%, and called it a winner.

## Try it

[**kestrel.victorarowo.com**](https://kestrel.victorarowo.com) lets anyone test a strategy, with no sign-in.
Fill in a sentence like "Hold *NVDA* while its *50*-day average is above its *200*-day average", and it
runs on real prices for any US stock, fund or major coin. It tells you whether the strategy beat simply
holding, or just got lucky, and gives you a link to share.

It keeps count of how many versions you've tried. The best of ten looks good by luck, so each new one has
more to prove. If you picked a strategy because you'd seen it work, set the start date to when you first
heard of it.

The AI agent, which takes ideas in plain English, is for the site's owner, because every session costs
money. Visitors can watch recordings.

## Do famous strategies still work?

Kestrel tested [fifteen of them](https://kestrel.victorarowo.com/claims), from the golden cross to sell in
May, on the years after they were published. None held up. The rules and pass marks were
[committed](claims/README.md) before the tests were run.

## Why you can believe the verdict

- **The final test is locked.** The server reserves the last fifth of the history before the first
  backtest. The agent can't see it, and it opens once, for one strategy.
- **Every attempt counts.** Each variant is recorded, down to every combination in a parameter grid,
  and the bar rises with the count.
- **It has to beat the obvious alternatives:** the market, and simply holding the same symbols
  equally. The second is much harder for a hand-picked list.
- **It was tested on noise.** On made-up prices with nothing to find, 0.4% of single ideas and none of
  600 tuned ones came out as worth pursuing. With a clear edge planted, about half did.

[docs/method.md](docs/method.md) has the rules, the measurements and what they can't protect
against. The statistics come from [tape](https://github.com/VictorArowo/tape), a separate project
about how much to trust a backtest.

## Then watch it on days that haven't happened yet

If an idea deserves more evidence, one click paper trades it on [Alpaca](https://alpaca.markets).
Only you can click it; the agent can't.

- It makes the same decisions as the backtest, from the same code and the same indicator values.
- The strategy is frozen when you deploy it, along with what the backtest led you to expect.
- Orders are saved before they're sent, so a crash can't lose one or send it twice. A test kills the
  process at every step of a day to check.
- Every fill, fee, split and dividend goes in an append-only ledger, compared with Alpaca daily.
  Differences are shown, not hidden.

## What the backtest assumes

Decisions use each day's close and fill at the next open, with 5 bps slippage and 25 bps crypto fees.
Indicators only see the past, and a test checks that changing the future can't change a decision.
Tuning is walk-forward. Rules can't compare a stock's price with a fixed number, because adjusted
prices give away later splits.

## How it fits together

```
web/ (Next.js 16, TypeScript)
  agent        OpenAI Responses API loop with nine validated tools
  UI           chat with result cards, strategy pages, paper portfolios
  paper/       order state machine, ledger, reconciliation with Alpaca
  SQLite       research records, strategies, portfolios, orders, ledger (Drizzle, libSQL)
        │ HTTP
crates/ (Rust)
  core         strategy format, validation, English rendering, indicators,
               backtester, decide(), metrics, walk-forward tuning, verdict (statistics: tape-stats)
  data         Alpaca daily bars with a local cache, symbol catalog
  server       the engine's HTTP API and CLI
```

A strategy is a JSON document the agent writes and the engine validates:

```json
{
  "name": "Oversold large caps",
  "universe": { "symbols": ["AAPL", "MSFT", "NVDA"] },
  "rules": [
    { "when": { "all": [
        { "lt": [{ "rsi": { "period": 14 } }, 30] },
        { "gt": [{ "price": {} }, { "sma": { "period": 200 } }] } ]},
      "then": { "buy": { "percent_of_portfolio": 20 } } },
    { "when": { "gt": [{ "rsi": { "period": 14 } }, 70] }, "then": { "sell": {} } }
  ],
  "risk": { "stop_loss_pct": 10 }
}
```

It renders as: *Buy 20% of the portfolio when RSI(14) < 30 and price > SMA(200). Sell the
position when RSI(14) > 70. Sells any position that falls 10% below its entry.*

## Running it

You need Rust, Node 22, a free [Alpaca](https://alpaca.markets) paper account and an OpenAI
API key. The database is a single SQLite file, `data/kestrel.db`.

```sh
cp .env.example .env               # then add your keys
cd web && npm install && npm run db:migrate && cd ..   # creates data/kestrel.db
cargo run -p kestrel-server -- serve    # the engine, on :7070
cd web && npm run dev -- -p 3100        # the app, on :3100
cd web && npm run paper                 # paper trading loop, every 15 minutes
```

## Deploying

`deploy/` has everything for one small server: Dockerfiles for the engine and the app, a
Compose file that runs them behind [Caddy](https://caddyserver.com) (automatic HTTPS) with a
paper trading loop, and a nightly SQLite backup. Pushing to `main` tests, builds both images
into GitHub's container registry and rolls the server onto them
(`.github/workflows/deploy.yml`).

The engine also works on its own:

```sh
cargo run -p kestrel-server -- backtest examples/crypto-trend.json --start 2022-01-01
```

## Development

```sh
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo test --release -p kestrel-core --test protocol -- --ignored --nocapture   # false-positive rates
cd web && npm run typecheck && npm run lint && npm test
```

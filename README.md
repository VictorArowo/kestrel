# Kestrel

**Find out whether a trading idea is worth pursuing.**

Describe the idea in plain English. An AI agent turns it into rules and researches them on years of
daily data, but the server keeps the most recent stretch locked. Each idea gets one look at it, and
fixed rules, not the AI, turn the result into a verdict: *worth pursuing*, *not proven* or *not
worth pursuing*. Most ideas aren't proven. If you want more evidence, one click paper trades it on
Alpaca.

It's a portfolio project in the spirit of [NexusTrade](https://nexustrade.io): a Rust engine
for the numbers, a Next.js app for the agent and the UI.

## What makes the verdict honest

- **A locked final test.** The last fifth of the history is reserved by the server before the first
  backtest. The agent can't see it, and it opens once, for one pinned strategy.
- **Every attempt is counted**, down to each combination in a grid, and the bar rises with the
  count.
- **Two benchmarks:** the market, and the strategy's own symbols held equally, which is the harder
  one for a hand-picked list.
- **It was tested on noise.** On made-up prices with nothing to find, 0.4% of single ideas and none
  of 600 tuned ones came out as worth pursuing. With a clear edge planted, about half did.
  [docs/method.md](docs/method.md) has the rules, the measurements and what they can't protect against.
- Decisions happen after each daily close and fill at the **next day's open**, with 5 bps
  slippage and 25 bps crypto fees.
- Every indicator only sees bars up to the current one, and a test checks that changing the
  future can't change past decisions.
- Tuning is walk-forward: each fold picks parameters on the past and is scored on what came next.
- Rules can't compare a stock's price with a fixed number, because adjusted prices leak later splits.
- **Paper trading uses the same decision function as the backtest.** A test replays a backtest
  day by day through that function and checks every decision matches.

## How it fits together

```
web/ (Next.js 16, TypeScript)
  agent        OpenAI Responses API loop with nine validated tools
  UI           chat with result cards, strategy pages, paper portfolios
  paper/       settles fills, asks the engine for decisions, sends Alpaca paper orders
  SQLite       conversations, strategies, portfolios, orders, equity (Drizzle, libSQL)
        │ HTTP
crates/ (Rust)
  core         strategy format, validation, English rendering, indicators,
               backtester, decide(), metrics, walk-forward tuning, verdict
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
cd web && npm run typecheck && npm run lint && npm run test:research
```

`docs/journal.md` is the build log: every decision, and the bugs and surprises along the way.

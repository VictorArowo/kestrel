# Kestrel

Find out whether a trading idea is worth pursuing. Describe one in plain English; an agent turns it
into a JSON strategy and researches it, a locked final test judges it once, and fixed rules give
the verdict. You can then deploy it to Alpaca paper trading. A portfolio piece, not commercial.

**Read `docs/journal.md` first.** It records every decision and why, and its last entry says
where the build stands and what's next. Add a dated entry after each milestone or notable
finding (bugs, surprising results, design choices). It's source material for a blog post.

## Layout

- `crates/core`: strategy format (`strategy.rs`), validation, English rendering, indicators,
  evaluator, `decide.rs` (shared with paper trading), backtester, metrics, walk-forward tuning
  (`optimize.rs`), the final test (`research.rs`, `verdict.rs`) and the statistics behind it
  (`evidence.rs`, meant to be swapped for a shared crate).
- `crates/data`: Alpaca daily bars with a JSON cache in `data/cache`, symbol catalog.
- `crates/server`: the `kestrel` binary: `serve` (HTTP API on :7070) and `backtest <file>`.
- `claims/`: famous strategies tested after publication. Its rules were fixed before the run; don't edit them.
- `web/src/lib/recipes.ts`, `web/src/app/api/test`: the public tester. It's open to anyone, so visitors only
  ever send a recipe name and values, never rules.
- `web/`: Next.js 16 app (UI, agent loop with the OpenAI Responses API via the `openai` SDK, SQLite via Drizzle and libSQL; the file is `data/kestrel.db`).
  Next 16 differs from older versions: read `web/node_modules/next/dist/docs/` before
  writing Next code (async `params`, `PageProps<'/route'>`, `RouteContext`).
- `web/src/agent/protocol.ts`: the research protocol (locked dates, trial count, one final test);
  its tables are in `web/src/db/research.ts`. `docs/method.md` explains the rules.
- `examples/`: strategy files.

## Commands

```sh
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo run -p kestrel-server -- serve
cargo run -p kestrel-server -- backtest examples/crypto-trend.json --start 2022-01-01
cd web && npm run dev -- -p 3100   # the app (3000 is taken by another project)
cd web && npm run paper            # paper trading loop; `-- --once` for a single cycle
cd web && npm test                 # paper trading (fake Alpaca and engine) and the research protocol; no keys, no network
cd web && npm run typecheck && npm run lint
```

The app's preview tool reads launch configs from the folder this project's first chat started
in (`/Users/victor/Projects/tape/.claude/launch.json`, git-ignored there), which has
`kestrel-engine` and `kestrel-web` entries.

## Production

A DigitalOcean droplet at 157.245.139.252 (Ubuntu 24.04, 1 vCPU, 2 GB) serves
https://kestrel.victorarowo.com. Everything is in `deploy/`: Dockerfiles, `compose.yml`
(engine, web, a paper trading loop, Caddy) and `backup.sh`. Pushing to `main` runs
`.github/workflows/deploy.yml`: tests, builds both images to GHCR, copies the Compose file over
and restarts. On the server everything lives in `/opt/kestrel` (`.env`, `data/kestrel.db`,
`backups/`), owned by the `deploy` user; SSH in as `deploy@157.245.139.252`. The DNS record is
an A record in Vercel DNS (victorarowo.com is managed there).

The live site is a read-only demo for visitors. Sign in at `/owner` with `KESTREL_OWNER_TOKEN`
(from `.env`) to run the agent, deploy and manage portfolios; it sets a 90-day cookie.

Migrations in `web/drizzle` run when the web container starts, before it serves; CI takes a
`backup.sh predeploy` copy of the database first. Each container gets only the variables
`compose.yml` lists for it. In production a missing `KESTREL_OWNER_TOKEN` means nobody is the
owner, not everybody.

`GET /api/paper/health` answers 503 when paper trading needs a look (a stuck or failed order, a
mismatch with Alpaca, a loop that stopped); the owner sees the details on the portfolio pages.

Only production runs paper trading: don't run `npm run paper` locally, since both would trade
on the same Alpaca paper account.

## Paper trading

`web/src/paper/`: `cycle.ts` runs one pass, `orders.ts` holds the order states and crash recovery,
`ledger.ts` turns entries into a book, `reconcile.ts` compares with Alpaca. The rules it depends on:

- Save before sending. A bar's whole plan and `last_decided_t` are written in one transaction, and
  an order is marked `submitting` before its request goes out.
- Only a definite 4xx is a rejection. Anything unclear is `unknown` until Alpaca is asked about the
  client order id, which is derived from portfolio, bar, side and symbol.
- `book` only changes through `post()` in `ledger.ts`, and always equals the sum of the ledger. The
  ledger is append-only: correct a mistake with an `adjustment`, never an edit.
- While an order for a symbol is unfinished, new orders for that symbol are recorded as `skipped`;
  the portfolio's other symbols trade as usual.
- Portfolios trade the copy of the strategy taken at deployment.
- Change any of this together with `tests/replay.test.ts`, which kills the cycle at every step.

## Conventions

- Backtests stay honest: decide after the close, fill at the next open, slippage and fees on,
  causal indicators. Don't add shortcuts that peek ahead.
- Nothing the agent can call may see past `research_end`, and the verdict comes from `verdict.rs`,
  never from the model. If you change a rule or threshold there, bump `RULES_VERSION`, rerun the
  ignored `protocol` test and update `docs/method.md`.
- Validation messages are written for the agent to act on, with paths like
  `rules[0].when.all[1]`.
- Secrets live in `.env` (see `.env.example`); never put keys in chat or commits.
- The agent may propose a paper deployment, but only a user click deploys.

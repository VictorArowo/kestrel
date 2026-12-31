//! Replays a strategy over history. Decisions are made after each bar closes and fill at the
//! next bar's open, with slippage and fees. `decide` is the same function paper trading calls.
//!
//! How orders fill:
//!
//! - A new decision about a symbol replaces whatever was still pending for it.
//! - Buys wait for the sells decided with them when they need the cash or the slot. A rebalance
//!   always waits: it swaps positions, so it shouldn't briefly hold both. This matters when stocks
//!   and crypto share a portfolio, because stocks can't sell until Monday.
//! - Cash short at the open is shared in proportion between buys of the same rule. Earlier
//!   decisions come first, then earlier rules.
//! - A symbol with no bar for a week is sold at its last close, less `delist_haircut_pct`.

use std::collections::BTreeMap;

use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::bar::{DAY, is_crypto};
use crate::decide::{Decision, MIN_FUNDED, Ranking, decide_with, is_current};
use crate::eval::{Evaluator, Market, period_id};
use crate::evidence::{self, Evidence};
use crate::metrics::{self, Metrics};
use crate::provenance;
use crate::strategy::{Action, Frequency, Strategy};

pub use crate::decide::{Book, Order, OrderKind, Pending, Position, decide};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BacktestConfig {
    /// First and last bar dates, as unix seconds.
    pub start: i64,
    pub end: i64,
    #[serde(default = "default_cash")]
    pub initial_cash: f64,
    /// Added to buys and taken off sells, in basis points of the open price.
    #[serde(default = "default_slippage")]
    pub slippage_bps: f64,
    #[serde(default)]
    pub stock_fee_bps: f64,
    #[serde(default = "default_crypto_fee")]
    pub crypto_fee_bps: f64,
    /// Defaults to SPY, or BTC/USD for an all-crypto universe.
    #[serde(default)]
    pub benchmark: Option<String>,
    /// Taken off the last close when a held symbol's data ends. A merger pays about the last
    /// price and a bankruptcy pays nothing; the data doesn't say which it was.
    #[serde(default = "default_haircut")]
    pub delist_haircut_pct: f64,
    /// Variants tried so far, this one included, for judging how lucky a result could be.
    #[serde(default = "default_trials")]
    pub trials: usize,
    /// How many random selections to compare a rebalance strategy with. 0 skips it.
    #[serde(default)]
    pub random_runs: usize,
}

fn default_cash() -> f64 {
    100_000.0
}
fn default_slippage() -> f64 {
    5.0
}
fn default_crypto_fee() -> f64 {
    25.0
}
fn default_haircut() -> f64 {
    10.0
}
fn default_trials() -> usize {
    1
}

impl BacktestConfig {
    pub fn new(start: i64, end: i64) -> Self {
        BacktestConfig {
            start,
            end,
            initial_cash: default_cash(),
            slippage_bps: default_slippage(),
            stock_fee_bps: 0.0,
            crypto_fee_bps: default_crypto_fee(),
            benchmark: None,
            delist_haircut_pct: default_haircut(),
            trials: default_trials(),
            random_runs: 0,
        }
    }

    pub fn benchmark_for(&self, s: &Strategy) -> String {
        self.benchmark.clone().unwrap_or_else(|| {
            if s.universe.symbols.iter().all(|sym| is_crypto(sym)) {
                "BTC/USD".into()
            } else {
                "SPY".into()
            }
        })
    }

    fn fee_rate(&self, symbol: &str) -> f64 {
        (if is_crypto(symbol) {
            self.crypto_fee_bps
        } else {
            self.stock_fee_bps
        }) / 10_000.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Side {
    Buy,
    Sell,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Fill {
    pub t: i64,
    pub symbol: String,
    pub side: Side,
    pub qty: f64,
    pub price: f64,
    pub fee: f64,
    pub reason: String,
}

/// A round trip: from opening a position until none of it is left. Selling a position in slices
/// is one trade, not several.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Trade {
    pub symbol: String,
    pub entry_t: i64,
    /// Average price paid, slippage included.
    pub entry_price: f64,
    pub exit_t: i64,
    /// Average price received, slippage included.
    pub exit_price: f64,
    pub qty: f64,
    /// After fees.
    pub pnl: f64,
    pub return_pct: f64,
    pub days_held: i64,
    /// Why the last of it was sold.
    pub exit_reason: String,
    /// How many sells it took.
    pub exits: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Holding {
    pub symbol: String,
    pub qty: f64,
    pub entry_price: f64,
    pub entry_t: i64,
    pub price: f64,
    pub value: f64,
    pub return_pct: f64,
    /// Profit so far on the whole round trip, after fees: what's been sold plus what's left.
    pub pnl: f64,
    /// The part of `pnl` already banked by partial sells.
    pub realised_pnl: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct Point {
    pub t: i64,
    pub v: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Benchmark {
    pub symbol: String,
    pub equity: Vec<Point>,
    pub metrics: Metrics,
}

/// Daily returns, aligned: `strategy[i]` is the return over the day ending `t[i]`.
#[derive(Debug, Clone, Default, Serialize)]
pub struct DailyReturns {
    pub t: Vec<i64>,
    pub strategy: Vec<f64>,
    pub benchmark: Option<Vec<f64>>,
    pub equal_weight: Vec<f64>,
}

/// The same strategy with its ranking replaced by a coin toss.
#[derive(Debug, Clone, Serialize)]
pub struct RandomSelection {
    pub runs: usize,
    /// Share of random selections the strategy's return beat, 0 to 100.
    pub beats_pct: f64,
    pub median_return_pct: f64,
    pub p95_return_pct: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct BacktestResult {
    pub start: i64,
    pub end: i64,
    pub initial_cash: f64,
    pub final_equity: f64,
    pub metrics: Metrics,
    pub equity: Vec<Point>,
    /// The market: SPY, or Bitcoin for crypto.
    pub benchmark: Option<Benchmark>,
    /// The strategy's own symbols held in equal weights, rebalanced monthly, with costs. This is
    /// the fairer comparison for a hand-picked list.
    pub equal_weight: Benchmark,
    pub random_selection: Option<RandomSelection>,
    /// Measured against whichever benchmark returned more, named in `evidence_benchmark`.
    pub evidence: Evidence,
    pub evidence_benchmark: String,
    pub returns: DailyReturns,
    pub trades: Vec<Trade>,
    pub fills: Vec<Fill>,
    pub holdings: Vec<Holding>,
    pub warnings: Vec<String>,
    pub strategy_hash: String,
    pub engine_version: String,
    pub data_hash: String,
    pub config: BacktestConfig,
}

pub const EQUAL_WEIGHT: &str = "Equal weight";

pub fn run(s: &Strategy, market: &Market, cfg: &BacktestConfig) -> Result<BacktestResult, String> {
    let sim = simulate(s, market, cfg)?;
    let timeline: Vec<i64> = sim.equity.iter().map(|p| p.t).collect();
    let mut warnings = sim.warnings(s, market, cfg);

    let benchmark_symbol = cfg.benchmark_for(s);
    let benchmark = buy_and_hold(market, &benchmark_symbol, &timeline, cfg.initial_cash);
    if benchmark.is_none() {
        warnings.push(format!("no data for benchmark {benchmark_symbol}"));
    }
    let equal_weight = equal_weight(s, market, cfg, &timeline);
    warnings.extend(hindsight(s, &equal_weight, benchmark.as_ref()));

    let returns = DailyReturns {
        t: timeline[1..].to_vec(),
        strategy: daily_returns(&sim.equity),
        benchmark: benchmark.as_ref().map(|b| daily_returns(&b.equity)),
        equal_weight: daily_returns(&equal_weight.equity),
    };
    // Judge against whichever was harder to beat.
    let (evidence_benchmark, against) = match (&benchmark, &returns.benchmark) {
        (Some(b), Some(r))
            if b.metrics.total_return_pct > equal_weight.metrics.total_return_pct =>
        {
            (b.symbol.clone(), r)
        }
        _ => (EQUAL_WEIGHT.to_string(), &returns.equal_weight),
    };
    let evidence = evidence::assess(
        &returns.strategy,
        Some(against),
        metrics::per_year(&sim.equity),
        cfg.trials,
    );

    let mut inputs = s.symbols();
    inputs.push(benchmark_symbol.clone());
    Ok(BacktestResult {
        start: timeline[0],
        end: *timeline.last().unwrap(),
        initial_cash: cfg.initial_cash,
        final_equity: sim.equity.last().unwrap().v,
        metrics: sim.metrics(),
        random_selection: random_selection(s, market, cfg, &sim),
        equity: sim.equity,
        benchmark,
        equal_weight,
        evidence,
        evidence_benchmark,
        returns,
        trades: sim.trades,
        fills: sim.fills,
        holdings: sim.holdings,
        warnings,
        strategy_hash: s.hash(),
        engine_version: provenance::engine_version().to_string(),
        data_hash: provenance::data_hash(market, &inputs, cfg.end),
        config: BacktestConfig {
            benchmark: Some(benchmark_symbol),
            ..cfg.clone()
        },
    })
}

pub fn daily_returns(equity: &[Point]) -> Vec<f64> {
    equity.windows(2).map(|w| w[1].v / w[0].v - 1.0).collect()
}

/// A finished simulation, before any comparison with benchmarks. Grid searches stop here.
#[derive(Debug, Clone)]
pub struct Simulation {
    pub equity: Vec<Point>,
    pub fills: Vec<Fill>,
    pub trades: Vec<Trade>,
    pub holdings: Vec<Holding>,
    /// Whether anything was held at each bar's close.
    pub exposed: Vec<bool>,
    clipped: usize,
    unfunded: usize,
    no_slot: usize,
    /// Symbols sold because their data ended, with the date of their last bar.
    ended: BTreeMap<String, i64>,
}

impl Simulation {
    pub fn metrics(&self) -> Metrics {
        let exposure =
            self.exposed.iter().filter(|e| **e).count() as f64 / self.exposed.len() as f64;
        Metrics {
            open_positions: self.holdings.len(),
            open_pnl: self.holdings.iter().fold(0.0, |sum, h| sum + h.pnl),
            ..metrics::compute(&self.equity, &self.trades, exposure)
        }
    }

    fn warnings(&self, s: &Strategy, market: &Market, cfg: &BacktestConfig) -> Vec<String> {
        let mut out = Vec::new();
        let (first_t, last_t) = (self.equity[0].t, self.equity.last().unwrap().t);
        for sym in &s.universe.symbols {
            let bars = market.bars(sym).unwrap_or(&[]);
            if let Some(b) = bars.first()
                && b.t > first_t + 7 * DAY
            {
                out.push(format!(
                    "{sym} has no data before {}, so it can't trade before then",
                    day(b.t)
                ));
            }
            if let Some(t) = self.ended.get(sym) {
                out.push(format!(
                    "{sym}'s data ends on {}; the position was sold at its last close less {}%",
                    day(*t),
                    cfg.delist_haircut_pct
                ));
            } else if let Some(i) = market.index_at(sym, last_t)
                && !is_current(market, sym, last_t)
            {
                out.push(format!("{sym}'s data ends on {}", day(bars[i].t)));
            }
        }
        let count = |n: usize| match n {
            1 => "1 buy was".to_string(),
            _ => format!("{n} buys were"),
        };
        if self.clipped > 0 {
            out.push(format!(
                "{} smaller than the rules asked for because cash ran short; buys from the same rule shared it equally",
                count(self.clipped)
            ));
        }
        if self.unfunded > 0 {
            out.push(format!("{} skipped for lack of cash", count(self.unfunded)));
        }
        if self.no_slot > 0 {
            out.push(format!(
                "{} skipped because max_positions was already reached",
                count(self.no_slot)
            ));
        }
        if self.fills.is_empty() {
            out.push("the strategy never traded in this period".into());
        }
        out
    }
}

fn day(t: i64) -> chrono::NaiveDate {
    chrono::DateTime::from_timestamp(t, 0)
        .expect("valid timestamp")
        .date_naive()
}

/// Runs the strategy without comparing it to anything.
pub fn simulate(s: &Strategy, market: &Market, cfg: &BacktestConfig) -> Result<Simulation, String> {
    let ev = Evaluator::new(market);
    simulate_with(s, &ev, cfg, &mut Ranking::Rule)
}

fn simulate_with(
    s: &Strategy,
    ev: &Evaluator,
    cfg: &BacktestConfig,
    ranking: &mut Ranking,
) -> Result<Simulation, String> {
    let market = ev.market();
    for sym in s.symbols() {
        if !market.has(&sym) {
            return Err(format!("no market data for {sym}"));
        }
    }
    let mut timeline: Vec<i64> = s
        .universe
        .symbols
        .iter()
        .flat_map(|sym| market.bars(sym).unwrap().iter().map(|b| b.t))
        .filter(|t| *t >= cfg.start && *t <= cfg.end)
        .collect();
    timeline.sort_unstable();
    timeline.dedup();
    if timeline.len() < 2 {
        return Err("not enough bars in the requested period".into());
    }
    let max_positions = s.risk.max_positions;
    Ok(replay(
        market,
        cfg,
        &timeline,
        max_positions,
        &mut |book, pending, t, prev_t| decide_with(s, ev, book, pending, t, prev_t, ranking),
    ))
}

type Decider<'a> = dyn FnMut(&Book, &[Pending], i64, Option<i64>) -> Decision + 'a;

/// The day loop: fill at the open, mark at the close, decide.
fn replay(
    market: &Market,
    cfg: &BacktestConfig,
    timeline: &[i64],
    max_positions: Option<usize>,
    decider: &mut Decider,
) -> Simulation {
    let mut account = Account {
        market,
        cfg,
        max_positions,
        book: Book {
            cash: cfg.initial_cash,
            positions: BTreeMap::new(),
        },
        trips: BTreeMap::new(),
        fills: Vec::new(),
        trades: Vec::new(),
        clipped: 0,
        unfunded: 0,
        ended: BTreeMap::new(),
    };
    let mut pending: Vec<Pending> = Vec::new();
    let mut equity = Vec::with_capacity(timeline.len());
    let mut exposed = Vec::with_capacity(timeline.len());
    let mut no_slot = 0;

    for (k, &t) in timeline.iter().enumerate() {
        account.close_ended(t);
        pending = account.fill(pending, t);
        equity.push(Point {
            t,
            v: account.book.equity(market, t),
        });
        exposed.push(!account.book.positions.is_empty());

        let prev_t = k.checked_sub(1).map(|i| timeline[i]);
        let d = decider(&account.book, &pending, t, prev_t);
        account.unfunded += d.unfunded;
        no_slot += d.no_slot;
        pending.retain(|p| {
            !d.cancel.contains(&p.order.symbol)
                && !d.orders.iter().any(|o| o.symbol == p.order.symbol)
        });
        pending.extend(
            d.orders
                .into_iter()
                .map(|order| Pending { order, decided: t }),
        );
    }

    Simulation {
        holdings: account.holdings(*timeline.last().unwrap()),
        equity,
        exposed,
        fills: account.fills,
        trades: account.trades,
        clipped: account.clipped,
        unfunded: account.unfunded,
        no_slot,
        ended: account.ended,
    }
}

/// Everything bought and sold since a position was opened.
#[derive(Debug, Default)]
struct RoundTrip {
    entry_t: i64,
    bought: f64,
    cost: f64,
    sold: f64,
    proceeds: f64,
    fees: f64,
    exits: usize,
}

struct Account<'a> {
    market: &'a Market,
    cfg: &'a BacktestConfig,
    max_positions: Option<usize>,
    book: Book,
    trips: BTreeMap<String, RoundTrip>,
    fills: Vec<Fill>,
    trades: Vec<Trade>,
    clipped: usize,
    unfunded: usize,
    ended: BTreeMap<String, i64>,
}

impl Account<'_> {
    /// Sells anything that hasn't had a bar for a week.
    fn close_ended(&mut self, t: i64) {
        let gone: Vec<String> = self
            .book
            .positions
            .keys()
            .filter(|sym| !is_current(self.market, sym, t))
            .cloned()
            .collect();
        for sym in gone {
            let bars = self.market.bars(&sym).unwrap();
            let last = bars[self.market.index_at(&sym, t).unwrap()];
            let price = last.c * (1.0 - self.cfg.delist_haircut_pct.clamp(0.0, 100.0) / 100.0);
            self.sell(&sym, 1.0, price, t, "data ended");
            self.ended.insert(sym, last.t);
        }
    }

    /// Fills what it can at this bar's open and returns what's still pending.
    fn fill(&mut self, mut pending: Vec<Pending>, t: i64) -> Vec<Pending> {
        let market = self.market;
        pending.retain(|p| is_current(market, &p.order.symbol, t));
        if pending.is_empty() {
            return pending;
        }
        let open = |sym: &str| market.bar_on(sym, t).map(|b| b.o);
        // A symbol that isn't trading today is valued at its last close.
        let price = |sym: &str| open(sym).or_else(|| market.close_at(sym, t));
        let equity = self.book.cash
            + self
                .book
                .positions
                .iter()
                .map(|(sym, p)| p.qty * price(sym).unwrap_or(p.entry_price))
                .sum::<f64>();
        // Signed dollars each order wants to trade: negative sells, positive buys.
        let wants = |book: &Book, o: &Order| {
            let held = book.positions.get(&o.symbol);
            let value = held.map_or(0.0, |p| p.qty * price(&o.symbol).unwrap_or(p.entry_price));
            match o.kind {
                OrderKind::Sell { fraction } => -value * fraction,
                OrderKind::Buy { .. } if held.is_some() => 0.0,
                OrderKind::Buy { dollars } => dollars,
                OrderKind::Target { weight } => {
                    let diff = weight * equity - value;
                    // Not worth a trade.
                    if diff.abs() < (equity * 0.005).max(1.0) {
                        0.0
                    } else {
                        diff
                    }
                }
            }
        };

        // All sells before any buy.
        let mut waiting = Vec::new();
        let mut buys: Vec<(Pending, f64)> = Vec::new();
        let mut blocked: Vec<i64> = Vec::new();
        for p in pending {
            let dollars = wants(&self.book, &p.order);
            let sym = &p.order.symbol;
            match open(sym) {
                Some(px) if dollars < 0.0 => {
                    let held = self.book.positions[sym].qty * px;
                    self.sell(sym, -dollars / held, px, t, &p.order.reason);
                }
                None if dollars < 0.0 => {
                    blocked.push(p.decided);
                    waiting.push(p);
                }
                _ if dollars > 0.0 => buys.push((p, dollars)),
                // Nothing to do at this price, but a market that hasn't opened may still move.
                None => waiting.push(p),
                Some(_) => {}
            }
        }

        // Then buys, a rule at a time. Money promised to an earlier rule's buys isn't spent on a
        // later one's just because those are still waiting for their market to open.
        buys.sort_by(|(a, _), (b, _)| {
            (a.decided, a.order.rule, &a.order.symbol).cmp(&(
                b.decided,
                b.order.rule,
                &b.order.symbol,
            ))
        });
        let mut free = self.book.cash;
        let key = |p: &Pending| (p.decided, p.order.rule);
        for group in buys.chunk_by(|a, b| key(&a.0) == key(&b.0)) {
            let cost = |sym: &str, dollars: f64| dollars * (1.0 + self.cfg.fee_rate(sym));
            let total: f64 = group.iter().map(|(p, d)| cost(&p.order.symbol, *d)).sum();
            let is_blocked = blocked.contains(&group[0].0.decided);
            let over_slots = self
                .max_positions
                .is_some_and(|max| self.book.positions.len() + group.len() > max);
            let is_swap = matches!(group[0].0.order.kind, OrderKind::Target { .. });
            if is_blocked && (is_swap || over_slots || total > free) {
                free = (free - total).max(0.0);
                waiting.extend(group.iter().map(|(p, _)| p.clone()));
                continue;
            }
            let scale = if total > free { free / total } else { 1.0 };
            for (p, dollars) in group {
                let sym = &p.order.symbol;
                let Some(px) = open(sym) else {
                    waiting.push(p.clone());
                    continue;
                };
                if scale < MIN_FUNDED || !self.buy(sym, dollars * scale, px, t, &p.order.reason) {
                    self.unfunded += 1;
                } else if p.order.clipped_from.is_some() || scale < 0.98 {
                    self.clipped += 1;
                }
            }
            free = (free - total * scale).max(0.0);
        }
        waiting
    }

    fn buy(&mut self, sym: &str, dollars: f64, open: f64, t: i64, reason: &str) -> bool {
        let fee_rate = self.cfg.fee_rate(sym);
        let dollars = dollars.min(self.book.cash / (1.0 + fee_rate));
        if dollars < 1.0 || open.is_nan() || open <= 0.0 {
            return false;
        }
        let price = open * (1.0 + self.cfg.slippage_bps / 10_000.0);
        let qty = dollars / price;
        let fee = dollars * fee_rate;
        self.book.cash -= dollars + fee;
        let p = self
            .book
            .positions
            .entry(sym.to_string())
            .or_insert(Position {
                qty: 0.0,
                entry_price: price,
                entry_t: t,
                entry_fees: 0.0,
            });
        p.entry_price = (p.qty * p.entry_price + qty * price) / (p.qty + qty);
        p.qty += qty;
        p.entry_fees += fee;
        let trip = self.trips.entry(sym.to_string()).or_insert(RoundTrip {
            entry_t: t,
            ..Default::default()
        });
        trip.bought += qty;
        trip.cost += dollars;
        trip.fees += fee;
        self.fills.push(Fill {
            t,
            symbol: sym.to_string(),
            side: Side::Buy,
            qty,
            price,
            fee,
            reason: reason.to_string(),
        });
        true
    }

    fn sell(&mut self, sym: &str, fraction: f64, open: f64, t: i64, reason: &str) {
        let Some(p) = self.book.positions.get_mut(sym) else {
            return;
        };
        let price = open * (1.0 - self.cfg.slippage_bps / 10_000.0);
        let fraction = fraction.clamp(0.0, 1.0);
        // Selling "25% of the position" for ever never closes it, so sweep up the last dollar.
        let all = fraction >= 0.9999 || p.qty * (1.0 - fraction) * price < 1.0;
        let qty = if all { p.qty } else { p.qty * fraction };
        let proceeds = qty * price;
        let fee = proceeds * self.cfg.fee_rate(sym);
        p.entry_fees -= p.entry_fees * qty / p.qty;
        p.qty -= qty;
        self.book.cash += proceeds - fee;
        self.fills.push(Fill {
            t,
            symbol: sym.to_string(),
            side: Side::Sell,
            qty,
            price,
            fee,
            reason: reason.to_string(),
        });
        let trip = self
            .trips
            .get_mut(sym)
            .expect("a position has a round trip");
        trip.sold += qty;
        trip.proceeds += proceeds;
        trip.fees += fee;
        trip.exits += 1;
        if !all {
            return;
        }
        self.book.positions.remove(sym);
        let trip = self.trips.remove(sym).unwrap();
        let pnl = trip.proceeds - trip.cost - trip.fees;
        self.trades.push(Trade {
            symbol: sym.to_string(),
            entry_t: trip.entry_t,
            entry_price: trip.cost / trip.bought,
            exit_t: t,
            exit_price: trip.proceeds / trip.sold,
            qty: trip.sold,
            pnl,
            return_pct: pnl / trip.cost * 100.0,
            days_held: (t - trip.entry_t) / DAY,
            exit_reason: reason.to_string(),
            exits: trip.exits,
        });
    }

    fn holdings(&self, t: i64) -> Vec<Holding> {
        self.book
            .positions
            .iter()
            .map(|(sym, p)| {
                let price = self.market.close_at(sym, t).unwrap_or(p.entry_price);
                let value = p.qty * price;
                let trip = &self.trips[sym];
                let pnl = value + trip.proceeds - trip.cost - trip.fees;
                // Fees still attached to what's held belong to the open part.
                let unrealised = value - p.qty * p.entry_price - p.entry_fees;
                Holding {
                    symbol: sym.clone(),
                    qty: p.qty,
                    entry_price: p.entry_price,
                    entry_t: p.entry_t,
                    price,
                    value,
                    return_pct: (price / p.entry_price - 1.0) * 100.0,
                    pnl,
                    realised_pnl: if trip.exits == 0 {
                        0.0
                    } else {
                        pnl - unrealised
                    },
                }
            })
            .collect()
    }
}

/// `symbol` bought at the first close it has and held.
pub(crate) fn buy_and_hold(
    market: &Market,
    symbol: &str,
    timeline: &[i64],
    cash: f64,
) -> Option<Benchmark> {
    let first = timeline.iter().find_map(|t| market.close_at(symbol, *t))?;
    let equity: Vec<Point> = timeline
        .iter()
        .map(|&t| Point {
            t,
            v: cash * market.close_at(symbol, t).unwrap_or(first) / first,
        })
        .collect();
    Some(Benchmark {
        symbol: symbol.to_string(),
        metrics: metrics::compute(&equity, &[], 1.0),
        equity,
    })
}

/// The strategy's universe in equal weights, rebalanced at the start of each month, through the
/// same fills and costs as the strategy.
pub(crate) fn equal_weight(
    s: &Strategy,
    market: &Market,
    cfg: &BacktestConfig,
    timeline: &[i64],
) -> Benchmark {
    let mut symbols: Vec<&String> = s.universe.symbols.iter().collect();
    symbols.sort_unstable();
    let sim = replay(market, cfg, timeline, None, &mut |book, _, t, prev_t| {
        let mut d = Decision::default();
        let month = |t| period_id(t, Frequency::Monthly);
        if prev_t.is_some_and(|p| month(p) == month(t)) {
            return d;
        }
        let live: Vec<&String> = symbols
            .iter()
            .copied()
            .filter(|sym| is_current(market, sym, t))
            .collect();
        let why = || "rebalance".to_string();
        for sym in book.positions.keys().filter(|sym| !live.contains(sym)) {
            let kind = OrderKind::Sell { fraction: 1.0 };
            d.orders.push(Order::new(sym, kind, why(), None));
        }
        let weight = 1.0 / live.len().max(1) as f64;
        for sym in live {
            let kind = OrderKind::Target { weight };
            d.orders.push(Order::new(sym, kind, why(), None));
        }
        d
    });
    Benchmark {
        symbol: EQUAL_WEIGHT.to_string(),
        metrics: sim.metrics(),
        equity: sim.equity,
    }
}

/// How the strategy compares with the same rules picking at random. Only for strategies that
/// choose some of their universe: with nothing to choose there's nothing to compare.
fn random_selection(
    s: &Strategy,
    market: &Market,
    cfg: &BacktestConfig,
    actual: &Simulation,
) -> Option<RandomSelection> {
    let limit = s.risk.max_positions.unwrap_or(usize::MAX);
    let chooses = s.rules.iter().any(
        |r| matches!(&r.then, Action::Rebalance(r) if r.top.min(limit) < s.universe.symbols.len()),
    );
    if cfg.random_runs == 0 || !chooses {
        return None;
    }
    let mut finals: Vec<f64> = (0..cfg.random_runs as u64)
        .into_par_iter()
        .map_init(
            || Evaluator::new(market),
            |ev, seed| {
                let mut rng = crate::rng::Rng::new(seed);
                let mut pick = || rng.uniform();
                let sim = simulate_with(s, ev, cfg, &mut Ranking::Custom(&mut pick)).ok()?;
                Some(sim.equity.last()?.v)
            },
        )
        .flatten()
        .collect();
    finals.sort_by(f64::total_cmp);
    let mine = actual.equity.last()?.v;
    let at = |q: f64| {
        (finals[((finals.len() - 1) as f64 * q) as usize] / cfg.initial_cash - 1.0) * 100.0
    };
    Some(RandomSelection {
        runs: finals.len(),
        beats_pct: finals.iter().filter(|v| **v < mine).count() as f64 / finals.len() as f64
            * 100.0,
        median_return_pct: at(0.5),
        p95_return_pct: at(0.95),
    })
}

/// A list of today's winners beats the market however it's traded. Say so when it did.
fn hindsight(s: &Strategy, own: &Benchmark, market: Option<&Benchmark>) -> Option<String> {
    let market = market?;
    let (a, b) = (own.metrics.cagr_pct, market.metrics.cagr_pct);
    if a <= b + 2.0 || s.universe.symbols == [market.symbol.clone()] {
        return None;
    }
    let what = if s.universe.symbols.len() == 1 {
        format!("simply holding {}", s.universe.symbols[0])
    } else {
        format!("holding these {} symbols equally", s.universe.symbols.len())
    };
    Some(format!(
        "{what} returned {a:.1}% a year against {b:.1}% for {}: the list was probably chosen knowing how it turned out, so beating {} proves little. Compare with equal weight instead",
        market.symbol, market.symbol
    ))
}

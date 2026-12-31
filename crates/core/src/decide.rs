//! What a strategy wants to do after a bar closes. Backtests and paper trading both call this.
//!
//! Every rule is evaluated first and sized second, so nothing depends on the order the universe is
//! listed in:
//!
//! - Money raised by the day's sells counts towards the day's buys.
//! - Rules get cash in the order they're written. Within one rule, if the buys add up to more
//!   than there is, they're all scaled down by the same factor.
//! - If more symbols qualify than `max_positions` leaves room for, the rule's `rank_by` decides,
//!   then alphabetical order.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::bar::DAY;
use crate::eval::{Ctx, Evaluator, Market, PositionView};
use crate::strategy::{Action, Buy, RankOrder, Rebalance, Strategy};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Position {
    pub qty: f64,
    pub entry_price: f64,
    pub entry_t: i64,
    /// Fees paid to open, not yet attributed to a closed trade.
    pub entry_fees: f64,
}

/// Cash and open positions.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Book {
    pub cash: f64,
    pub positions: BTreeMap<String, Position>,
}

impl Book {
    /// Marked at the latest close at or before `t`.
    pub fn equity(&self, market: &Market, t: i64) -> f64 {
        self.cash
            + self
                .positions
                .keys()
                .map(|sym| self.value_of(market, sym, t))
                .sum::<f64>()
    }

    pub(crate) fn value_of(&self, market: &Market, sym: &str, t: i64) -> f64 {
        self.positions.get(sym).map_or(0.0, |p| {
            p.qty * market.close_at(sym, t).unwrap_or(p.entry_price)
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Order {
    pub symbol: String,
    #[serde(flatten)]
    pub kind: OrderKind,
    pub reason: String,
    /// Which rule asked for it, from 0. None for stops and targets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule: Option<usize>,
    /// The dollars the rule asked for, when there wasn't enough cash for all of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clipped_from: Option<f64>,
}

impl Order {
    pub(crate) fn new(symbol: &str, kind: OrderKind, reason: String, rule: Option<usize>) -> Self {
        Order {
            symbol: symbol.to_string(),
            kind,
            reason,
            rule,
            clipped_from: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum OrderKind {
    /// Open a position with this many dollars.
    Buy { dollars: f64 },
    /// Sell this fraction of the position.
    Sell { fraction: f64 },
    /// Resize the position to this fraction of equity.
    Target { weight: f64 },
}

/// An order that hasn't filled yet, because its market hasn't opened or it's waiting for a sell.
#[derive(Debug, Clone)]
pub struct Pending {
    pub order: Order,
    /// The bar it was decided on. Orders from one decision share it.
    pub decided: i64,
}

#[derive(Debug, Clone, Default)]
pub struct Decision {
    /// At most one order per symbol. Each replaces whatever was pending for its symbol.
    pub orders: Vec<Order>,
    /// Symbols whose pending buy is no longer wanted.
    pub cancel: Vec<String>,
    /// Buys dropped because there was next to no cash for them.
    pub unfunded: usize,
    /// Buys dropped because every position slot was taken.
    pub no_slot: usize,
}

/// How a rebalance rule orders its candidates.
pub enum Ranking<'r> {
    /// By the rule's own `by`.
    Rule,
    /// By this function instead: used to compare a strategy with picking at random.
    Custom(&'r mut dyn FnMut() -> f64),
}

/// A buy that would get less than this share of what it asked for is dropped. A sliver of the
/// intended position isn't the trade the rule describes, and it would still use up a slot.
pub const MIN_FUNDED: f64 = 0.05;

/// What the strategy wants to do after the bar dated `t` closes, with nothing already pending.
/// Schedules fire if a period boundary was crossed since `prev_t`: the previous bar in a
/// backtest, the last decision in paper trading, None on the very first decision.
pub fn decide(
    s: &Strategy,
    ev: &Evaluator,
    book: &Book,
    t: i64,
    prev_t: Option<i64>,
) -> Vec<Order> {
    decide_with(s, ev, book, &[], t, prev_t, &mut Ranking::Rule).orders
}

struct BuyGroup<'a> {
    rule: usize,
    buy: &'a Buy,
    symbols: Vec<&'a str>,
}

pub fn decide_with(
    s: &Strategy,
    ev: &Evaluator,
    book: &Book,
    pending: &[Pending],
    t: i64,
    prev_t: Option<i64>,
    ranking: &mut Ranking,
) -> Decision {
    let market = ev.market();
    let mut out = Decision::default();
    let mut touched: HashSet<&str> = HashSet::new();
    let equity = book.equity(market, t);
    let mut universe: Vec<&String> = s.universe.symbols.iter().collect();
    universe.sort_unstable();

    // Stops and targets come first so a rule can't reopen a position the same day.
    for (sym, p) in &book.positions {
        let Some(bar) = market.bar_on(sym, t) else {
            continue;
        };
        let ret = (bar.c / p.entry_price - 1.0) * 100.0;
        let reason = match (s.risk.stop_loss_pct, s.risk.take_profit_pct) {
            (Some(stop), _) if ret <= -stop => "stop loss",
            (_, Some(target)) if ret >= target => "take profit",
            _ => continue,
        };
        let kind = OrderKind::Sell { fraction: 1.0 };
        out.orders.push(Order::new(sym, kind, reason.into(), None));
        touched.insert(sym);
    }

    let pending_buy = |sym: &str| {
        !book.positions.contains_key(sym)
            && pending
                .iter()
                .any(|p| p.order.symbol == sym && !matches!(p.order.kind, OrderKind::Sell { .. }))
    };

    // First, which rule wins each symbol.
    let mut groups: Vec<BuyGroup> = Vec::new();
    for (i, rule) in s.rules.iter().enumerate() {
        let reason = format!("rule {}", i + 1);
        match &rule.then {
            Action::Buy(_) | Action::Sell(_) => {
                let mut buys = Vec::new();
                for &sym in &universe {
                    if touched.contains(sym.as_str()) || market.bar_on(sym, t).is_none() {
                        continue;
                    }
                    let position = book.positions.get(sym);
                    let relevant = match &rule.then {
                        Action::Buy(_) => position.is_none(),
                        _ => position.is_some() || pending_buy(sym),
                    };
                    let ctx = symbol_ctx(market, sym, t, prev_t, position);
                    if !relevant || !ev.condition(&rule.when, &ctx) {
                        continue;
                    }
                    touched.insert(sym);
                    match &rule.then {
                        Action::Buy(_) => buys.push(sym.as_str()),
                        Action::Sell(_) if position.is_none() => out.cancel.push(sym.clone()),
                        Action::Sell(sell) => {
                            let fraction = sell.percent_of_position.unwrap_or(100.0) / 100.0;
                            let kind = OrderKind::Sell { fraction };
                            out.orders
                                .push(Order::new(sym, kind, reason.clone(), Some(i)));
                        }
                        Action::Rebalance(_) => unreachable!(),
                    }
                }
                if let Action::Buy(buy) = &rule.then
                    && !buys.is_empty()
                {
                    groups.push(BuyGroup {
                        rule: i,
                        buy,
                        symbols: buys,
                    });
                }
            }
            Action::Rebalance(r) => {
                let ctx = Ctx {
                    t,
                    prev_t,
                    symbol: None,
                    position: None,
                };
                if !ev.condition(&rule.when, &ctx) {
                    continue;
                }
                let slots = r.top.min(s.risk.max_positions.unwrap_or(usize::MAX)).max(1);
                let chosen = rank(s, ev, book, r, t, prev_t, slots, ranking);
                let leaving = book
                    .positions
                    .keys()
                    .filter(|sym| !chosen.contains(&sym.as_str()));
                for sym in leaving {
                    if touched.insert(sym) {
                        let kind = OrderKind::Sell { fraction: 1.0 };
                        let why = format!("{reason}: rebalance out");
                        out.orders.push(Order::new(sym, kind, why, Some(i)));
                    }
                }
                for p in pending {
                    let sym = &p.order.symbol;
                    if pending_buy(sym) && !chosen.contains(&sym.as_str()) {
                        out.cancel.push(sym.clone());
                    }
                }
                let weight = 1.0 / slots as f64;
                for sym in chosen {
                    if touched.insert(sym) {
                        let kind = OrderKind::Target { weight };
                        let why = format!("{reason}: rebalance");
                        out.orders.push(Order::new(sym, kind, why, Some(i)));
                    }
                }
            }
        }
    }

    // Then size the buys. Work out the cash and slots they'll have once everything else is done.
    let mut cash = book.cash;
    let mut open: HashSet<&str> = book.positions.keys().map(String::as_str).collect();
    let still_pending = pending.iter().map(|p| &p.order).filter(|o| {
        !out.orders.iter().any(|n| n.symbol == o.symbol)
            && !out.cancel.contains(&o.symbol)
            && !groups
                .iter()
                .any(|g| g.symbols.contains(&o.symbol.as_str()))
    });
    for o in out.orders.iter().chain(still_pending) {
        let value = book.value_of(market, &o.symbol, t);
        match o.kind {
            OrderKind::Sell { fraction } => {
                cash += value * fraction;
                if fraction >= 1.0 {
                    open.remove(o.symbol.as_str());
                }
            }
            OrderKind::Buy { dollars } => {
                cash -= dollars;
                open.insert(&o.symbol);
            }
            OrderKind::Target { weight } => {
                cash -= weight * equity - value;
                open.insert(&o.symbol);
            }
        }
    }
    let mut cash = cash.max(0.0);
    let mut free_slots = s
        .risk
        .max_positions
        .map(|max| max.saturating_sub(open.len()));

    let mut buys = Vec::new();
    for g in groups {
        let mut symbols = g.symbols;
        let score = |sym: &str| {
            let v = g.buy.rank_by.as_ref().map_or(0.0, |e| {
                ev.value(e, &symbol_ctx(market, sym, t, prev_t, None))
            });
            match g.buy.order {
                _ if !v.is_finite() => f64::NEG_INFINITY,
                RankOrder::Highest => v,
                RankOrder::Lowest => -v,
            }
        };
        let scores: BTreeMap<&str, f64> = symbols.iter().map(|sym| (*sym, score(sym))).collect();
        symbols.sort_by(|a, b| scores[b].total_cmp(&scores[a]).then_with(|| a.cmp(b)));
        if let Some(free) = &mut free_slots {
            out.no_slot += symbols.len().saturating_sub(*free);
            symbols.truncate(*free);
            *free -= symbols.len();
        }
        let (wanted, least) = if let Some(p) = g.buy.percent_of_portfolio {
            (equity * p / 100.0, 1.0)
        } else if let Some(p) = g.buy.percent_of_cash {
            // Once fully invested, a percentage of the loose change isn't a position.
            (cash * p / 100.0, (equity * 0.001).max(1.0))
        } else {
            (g.buy.amount.unwrap_or(0.0), 1.0)
        };
        let total = wanted * symbols.len() as f64;
        let scale = if total > cash { cash / total } else { 1.0 };
        let dollars = wanted * scale;
        if scale < MIN_FUNDED || dollars < least {
            out.unfunded += symbols.len();
            continue;
        }
        cash -= dollars * symbols.len() as f64;
        for sym in symbols {
            let kind = OrderKind::Buy { dollars };
            let mut o = Order::new(sym, kind, format!("rule {}", g.rule + 1), Some(g.rule));
            o.clipped_from = (scale < 1.0).then_some(wanted);
            buys.push(o);
        }
    }
    out.orders.extend(buys);
    out
}

/// The symbols a rebalance wants to hold, best first. Ties go in alphabetical order.
#[allow(clippy::too_many_arguments)]
fn rank<'a>(
    s: &'a Strategy,
    ev: &Evaluator,
    book: &Book,
    r: &Rebalance,
    t: i64,
    prev_t: Option<i64>,
    slots: usize,
    ranking: &mut Ranking,
) -> Vec<&'a str> {
    let market = ev.market();
    let mut symbols: Vec<&str> = s.universe.symbols.iter().map(String::as_str).collect();
    symbols.sort_unstable();
    let mut ranked: Vec<(&str, f64)> = symbols
        .into_iter()
        .filter(|sym| is_current(market, sym, t))
        .filter_map(|sym| {
            let ctx = symbol_ctx(market, sym, t, prev_t, book.positions.get(sym));
            if let Some(f) = &r.filter
                && !ev.condition(f, &ctx)
            {
                return None;
            }
            // A random pick chooses from the same symbols the rule could have ranked.
            let score = ev.value(&r.by, &ctx);
            if !score.is_finite() {
                return None;
            }
            match ranking {
                Ranking::Rule => Some((sym, score)),
                Ranking::Custom(f) => Some((sym, f())),
            }
        })
        .collect();
    ranked.sort_by(|a, b| match r.order {
        RankOrder::Highest => b.1.total_cmp(&a.1),
        RankOrder::Lowest => a.1.total_cmp(&b.1),
    });
    ranked.into_iter().take(slots).map(|(sym, _)| sym).collect()
}

fn symbol_ctx<'a>(
    market: &Market,
    sym: &'a str,
    t: i64,
    prev_t: Option<i64>,
    position: Option<&Position>,
) -> Ctx<'a> {
    // Schedules count from this symbol's previous bar, so a month that begins on a weekend begins
    // on Monday for stocks, or from the last decision when that was further back.
    let previous_bar = market
        .index_at(sym, t)
        .and_then(|i| i.checked_sub(1))
        .map(|i| market.bars(sym).unwrap()[i].t);
    Ctx {
        t,
        prev_t: prev_t.zip(previous_bar).map(|(a, b)| a.min(b)),
        symbol: Some(sym),
        position: position.map(|p| PositionView {
            entry_price: p.entry_price,
            entry_t: p.entry_t,
        }),
    }
}

/// Longer than this without a bar and a symbol counts as delisted, or its data as missing.
pub const GONE_AFTER: i64 = 7 * DAY;

pub(crate) fn is_current(market: &Market, sym: &str, t: i64) -> bool {
    market
        .index_at(sym, t)
        .is_some_and(|i| t - market.bars(sym).unwrap()[i].t <= GONE_AFTER)
}

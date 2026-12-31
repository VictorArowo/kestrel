//! One test per finding of the December 2026 audit (K8 and K10 to K14 in its roadmap), rebuilt
//! from its probes on made-up prices.

mod common;

use std::collections::{BTreeMap, HashMap};

use common::*;
use kestrel_core::backtest::{self, BacktestConfig, Book, OrderKind, Position, Side, decide};
use kestrel_core::bar::{Bar, DAY};
use kestrel_core::eval::{Ctx, Evaluator};
use kestrel_core::optimize::{self, OptimizeSpec};
use kestrel_core::validate::{Issue, Severity, validate};
use kestrel_core::{Market, provenance};
use serde_json::{Value, json};

fn errors(v: Value) -> Vec<Issue> {
    validate(&strategy(v))
        .into_iter()
        .filter(|i| i.severity == Severity::Error)
        .collect()
}

// ---- K12: orders, cash and slots ----

/// Stocks and Bitcoin in one rotation. On a Friday decision the stock can't sell until Monday, and
/// the coin used to try to buy on Saturday with no cash and give up.
#[test]
fn a_rotation_across_calendars_waits_for_the_sale_that_funds_it() {
    let days = 800;
    let m = market(vec![
        ("STK", walk(&weekdays(days), 1, 0.0004, 0.01)),
        ("C/USD", walk(&every_day(days), 2, 0.0004, 0.02)),
    ]);
    let s = strategy(
        json!({"name":"rotate","universe":{"symbols":["STK","C/USD"]},"rules":[
        {"when":{"schedule":"weekly"},"then":{"rebalance":{"top":1,"by":{"return":{"period":10}}}}}]}),
    );
    let r = backtest::run(&s, &m, &free(T0 + 30 * DAY, T0 + (days - 1) * DAY, "STK")).unwrap();
    // Every way out of one symbol is followed by a way into the other.
    let (buys, sells): (Vec<_>, Vec<_>) = r.fills.iter().partition(|f| f.side == Side::Buy);
    assert!(sells.len() > 20, "should rotate often, got {}", sells.len());
    assert_eq!(buys.len(), sells.len() + 1);
    assert!(r.metrics.exposure_pct > 95.0, "{}", r.metrics.exposure_pct);
    assert!(
        r.warnings.iter().all(|w| !w.contains("skipped")),
        "{:?}",
        r.warnings
    );
}

#[test]
fn a_new_decision_replaces_the_pending_one() {
    let days = 700;
    let m = market(vec![
        ("AAA", walk(&weekdays(days), 3, 0.0, 0.01)),
        ("BBB", walk(&weekdays(days), 4, 0.0, 0.01)),
        ("C/USD", walk(&every_day(days), 5, 0.0, 0.02)),
    ]);
    // Decides every day, weekends included, while stock orders are stuck until Monday.
    let s = strategy(
        json!({"name":"daily","universe":{"symbols":["AAA","BBB","C/USD"]},"rules":[
        {"when":{"schedule":"daily"},"then":{"rebalance":{"top":2,"by":{"return":{"period":10}}}}}]}),
    );
    let r = backtest::run(&s, &m, &free(T0 + 30 * DAY, T0 + (days - 1) * DAY, "AAA")).unwrap();
    let mut per_day: BTreeMap<(i64, &str), usize> = BTreeMap::new();
    for f in &r.fills {
        *per_day.entry((f.t, &f.symbol)).or_default() += 1;
    }
    assert!(
        per_day.values().all(|n| *n == 1),
        "one fill per symbol a day"
    );

    let mut held: BTreeMap<&str, f64> = BTreeMap::new();
    for p in &r.equity {
        for f in r.fills.iter().filter(|f| f.t == p.t) {
            let sign = if f.side == Side::Buy { 1.0 } else { -1.0 };
            *held.entry(&f.symbol).or_default() += sign * f.qty;
        }
        held.retain(|_, q| *q > 1e-9);
        assert!(held.len() <= 2, "held {held:?} at {}", p.t);
    }
}

#[test]
fn max_positions_counts_buys_still_waiting_to_fill() {
    // The stock signals on Friday and fills on Monday; the coin signals on Saturday in between.
    let m = market(vec![
        (
            "STK",
            flat(&weekdays(14), |i| if i >= 4 { 110.0 } else { 100.0 }),
        ),
        (
            "C/USD",
            flat(&every_day(14), |i| if i >= 5 { 110.0 } else { 100.0 }),
        ),
    ]);
    let s = strategy(
        json!({"name":"one","universe":{"symbols":["STK","C/USD"]},"rules":[
        {"when":{"gt":[{"return":{"period":1}},5]},"then":{"buy":{"percent_of_portfolio":40}}}],
        "risk":{"max_positions":1}}),
    );
    let r = backtest::run(&s, &m, &free(T0, T0 + 13 * DAY, "STK")).unwrap();
    assert_eq!(r.holdings.len(), 1);
    assert_eq!(r.holdings[0].symbol, "STK");
    assert!(
        r.warnings.iter().any(|w| w.contains("max_positions")),
        "{:?}",
        r.warnings
    );
}

#[test]
fn max_positions_limits_a_rebalance_and_validation_says_so() {
    let m = market(
        ["AAA", "BBB", "CCC", "DDD"]
            .iter()
            .enumerate()
            .map(|(i, s)| (*s, walk(&weekdays(200), 10 + i as u64, 0.0, 0.01)))
            .collect(),
    );
    let s = strategy(
        json!({"name":"m","universe":{"symbols":["AAA","BBB","CCC","DDD"]},"rules":[
        {"when":{"schedule":"monthly"},"then":{"rebalance":{"top":3,"by":{"return":{"period":20}}}}}],
        "risk":{"max_positions":1}}),
    );
    let r = backtest::run(&s, &m, &free(T0 + 40 * DAY, T0 + 199 * DAY, "AAA")).unwrap();
    assert_eq!(r.holdings.len(), 1);
    assert!(validate(&s).iter().any(|i| i.path == "risk.max_positions"));
}

fn permutations(items: &[&'static str]) -> Vec<Vec<&'static str>> {
    if items.len() < 2 {
        return vec![items.to_vec()];
    }
    (0..items.len())
        .flat_map(|i| {
            let mut rest = items.to_vec();
            let first = rest.remove(i);
            permutations(&rest).into_iter().map(move |mut p| {
                p.insert(0, first);
                p
            })
        })
        .collect()
}

#[test]
fn the_order_symbols_are_listed_in_never_matters() {
    let names = ["AAA", "BBB", "CCC", "DDD"];
    let m = market(
        names
            .iter()
            .enumerate()
            .map(|(i, s)| (*s, walk(&weekdays(700), 20 + i as u64, 0.0003, 0.015)))
            .collect(),
    );
    for (then, max) in [
        (json!({"buy":{"percent_of_portfolio":50}}), 99),
        (json!({"buy":{"percent_of_cash":70}}), 99),
        (json!({"buy":{"percent_of_portfolio":50}}), 2),
        (
            json!({"buy":{"percent_of_portfolio":50,"rank_by":{"return":{"period":20}},"order":"lowest"}}),
            2,
        ),
    ] {
        let run = |symbols: &Vec<&str>| {
            let s = strategy(json!({"name":"x","universe":{"symbols":symbols},"rules":[
                {"when":{"lt":[{"rsi":{"period":5}},35]},"then":then},
                {"when":{"gt":[{"rsi":{"period":5}},65]},"then":{"sell":{}}}],
                "risk":{"max_positions":max}}));
            let r = backtest::run(&s, &m, &free(T0 + 30 * DAY, T0 + 699 * DAY, "AAA")).unwrap();
            assert!(r.fills.len() > 20);
            (r.final_equity.to_bits(), r.strategy_hash)
        };
        let all = permutations(&names);
        let first = run(&all[0]);
        assert!(all.iter().all(|p| run(p) == first), "{then} with max {max}");
    }
}

#[test]
fn short_cash_is_shared_equally_and_reported() {
    let m = market(
        ["A", "B", "C", "D"]
            .iter()
            .map(|s| (*s, flat(&every_day(30), |_| 100.0)))
            .collect(),
    );
    let s = strategy(
        json!({"name":"c","universe":{"symbols":["A","B","C","D"]},"rules":[
        {"when":{"schedule":"quarterly"},"then":{"buy":{"percent_of_portfolio":30}}}]}),
    );
    let r = backtest::run(&s, &m, &free(T0, T0 + 29 * DAY, "A")).unwrap();
    let sizes: Vec<f64> = r.fills.iter().map(|f| f.qty * f.price).collect();
    assert_eq!(sizes, vec![25_000.0; 4]);
    assert!(
        r.warnings
            .iter()
            .any(|w| w.starts_with("4 buys were smaller")),
        "{:?}",
        r.warnings
    );

    let book = Book {
        cash: 100_000.0,
        ..Default::default()
    };
    let orders = decide(&s, &Evaluator::new(&m), &book, T0, None);
    assert!(
        orders
            .iter()
            .all(|o| o.kind == OrderKind::Buy { dollars: 25_000.0 })
    );
    assert!(orders.iter().all(|o| o.clipped_from == Some(30_000.0)));
}

#[test]
fn rank_by_decides_who_gets_the_last_slot() {
    let m = market(vec![
        ("SLOW", flat(&every_day(30), |i| 100.0 + i as f64)),
        ("FAST", flat(&every_day(30), |i| 100.0 + 3.0 * i as f64)),
        ("ALSO", flat(&every_day(30), |i| 100.0 + 2.0 * i as f64)),
    ]);
    let held = |buy: Value| {
        let s = strategy(
            json!({"name":"r","universe":{"symbols":["SLOW","FAST","ALSO"]},"rules":[
            {"when":{"gt":[{"return":{"period":5}},0]},"then":{"buy":buy}}],"risk":{"max_positions":1}}),
        );
        let r = backtest::run(&s, &m, &free(T0, T0 + 29 * DAY, "SLOW")).unwrap();
        (r.holdings[0].symbol.clone(), validate(&s).len())
    };
    let ranked = json!({"percent_of_portfolio":50,"rank_by":{"return":{"period":5}}});
    assert_eq!(held(ranked), ("FAST".into(), 0));
    // Without it, alphabetical order, and validation points that out.
    assert_eq!(held(json!({"percent_of_portfolio":50})), ("ALSO".into(), 1));
}

#[test]
fn a_sale_funds_a_buy_decided_the_same_day() {
    let m = market(vec![
        (
            "OLD",
            flat(&every_day(20), |i| if i < 10 { 100.0 } else { 90.0 }),
        ),
        (
            "NEW",
            flat(&every_day(20), |i| if i < 10 { 100.0 } else { 110.0 }),
        ),
    ]);
    // The buy rule is written first, but the cash only exists once the sell has happened.
    let s = strategy(
        json!({"name":"swap","universe":{"symbols":["OLD","NEW"]},"rules":[
        {"when":{"gt":[{"return":{"period":1}},5]},"then":{"buy":{"percent_of_portfolio":100}}},
        {"when":{"lt":[{"return":{"period":1}},-5]},"then":{"sell":{}}}]}),
    );
    let ev = Evaluator::new(&m);
    let position = Position {
        qty: 1000.0,
        entry_price: 100.0,
        entry_t: T0,
        entry_fees: 0.0,
    };
    let book = Book {
        cash: 0.0,
        positions: BTreeMap::from([("OLD".into(), position)]),
    };
    let t = T0 + 10 * DAY;
    let orders = decide(&s, &ev, &book, t, Some(t - DAY));
    assert_eq!(orders.len(), 2);
    assert_eq!(orders[0].kind, OrderKind::Sell { fraction: 1.0 });
    assert_eq!(orders[1].kind, OrderKind::Buy { dollars: 90_000.0 });
}

// ---- K8: the same inputs live as in the backtest ----

/// Live decisions load a short window ending today; a backtest loads years. Rebuild the live
/// window for every day and check no signal differs.
#[test]
fn a_live_window_gives_the_same_signals_as_a_long_history() {
    let bars = walk(&weekdays(1500), 40, 0.0002, 0.015);
    let full = market(vec![("AAA", bars.clone())]);
    let long = Evaluator::new(&full);
    let x = |v: Value| -> Value { v };
    for (name, buy, sell) in [
        (
            "rsi",
            json!({"lt":[{"rsi":{"period":14}},40]}),
            json!({"gt":[{"rsi":{"period":14}},60]}),
        ),
        (
            "ema",
            json!({"crosses_above":[{"ema":{"period":10}},{"ema":{"period":30}}]}),
            json!({"crosses_below":[{"ema":{"period":10}},{"ema":{"period":30}}]}),
        ),
        (
            "macd",
            json!({"crosses_above":[{"macd":{}},{"macd":{"line":"signal"}}]}),
            json!({"crosses_below":[{"macd":{}},{"macd":{"line":"signal"}}]}),
        ),
        (
            "atr",
            json!({"gt":[{"sub":[{"high":{}},{"low":{}}]},{"atr":{"period":14}}]}),
            json!({"lt":[{"sub":[{"high":{}},{"low":{}}]},{"atr":{"period":14}}]}),
        ),
    ] {
        let s = strategy(json!({"name":name,"universe":{"symbols":["AAA"]},"rules":[
            {"when":x(buy),"then":{"buy":{"percent_of_portfolio":50}}},{"when":x(sell),"then":{"sell":{}}}]}));
        let mut signals = 0;
        for i in 600..bars.len() {
            let window = market(vec![("AAA", bars[i + 1 - s.lookback()..=i].to_vec())]);
            let short = Evaluator::new(&window);
            let ctx = Ctx {
                t: bars[i].t,
                prev_t: Some(bars[i - 1].t),
                symbol: Some("AAA"),
                position: None,
            };
            for r in &s.rules {
                let a = long.condition(&r.when, &ctx);
                assert_eq!(a, short.condition(&r.when, &ctx), "{name} on bar {i}");
                signals += usize::from(a);
            }
        }
        assert!(signals > 10, "{name} should signal, got {signals}");
    }
}

#[test]
fn a_missed_day_does_not_skip_the_monthly_rebalance() {
    let days = weekdays(120);
    let m = market(vec![("AAA", flat(&days, |_| 100.0))]);
    let ev = Evaluator::new(&m);
    let date = |month: u32, day: u32| {
        chrono::NaiveDate::from_ymd_opt(2024, month, day)
            .unwrap()
            .and_hms_opt(0, 0, 0)
            .unwrap()
            .and_utc()
            .timestamp()
    };
    let book = Book {
        cash: 100_000.0,
        ..Default::default()
    };
    for then in [
        json!({"buy":{"percent_of_portfolio":100}}),
        json!({"rebalance":{"top":1,"by":{"return":{"period":5}}}}),
    ] {
        let s = strategy(json!({"name":"m","universe":{"symbols":["AAA"]},"rules":[
            {"when":{"schedule":"monthly"},"then":then}]}));
        let n = |t, last| decide(&s, &ev, &book, t, last).len();
        // The cycle on 1 April never ran, so the one on the 2nd still owes the rebalance.
        assert_eq!(n(date(4, 2), Some(date(3, 29))), 1);
        assert_eq!(n(date(4, 2), Some(date(4, 1))), 0);
        // The first decision ever counts as due, live and in a backtest alike.
        assert_eq!(n(date(3, 13), None), 1);
        let r = backtest::run(&s, &m, &free(date(3, 13), date(3, 20), "AAA")).unwrap();
        assert_eq!(r.fills[0].t, date(3, 14));
    }
}

// ---- K11: adjusted prices leak later splits ----

fn when(universe: Value, condition: Value) -> Vec<Issue> {
    errors(json!({"name":"p","universe":{"symbols":universe},"rules":[
        {"when":condition,"then":{"buy":{"percent_of_portfolio":10}}}]}))
}

#[test]
fn absolute_price_levels_are_rejected_for_stocks() {
    let stocks = json!(["AAPL", "NVDA"]);
    for c in [
        json!({"lt":[{"price":{}},10]}),
        json!({"gt":[500, {"sma":{"period":50}}]}),
        json!({"crosses_above":[{"macd":{}},2]}),
        json!({"gt":[{"atr":{"period":14}},3]}),
        json!({"gt":[{"volume":{}},1000000]}),
        json!({"gt":[{"price":{}},{"add":[{"sma":{"period":20}},5]}]}),
        json!({"not":{"any":[{"lte":[{"mul":[{"price":{}},2]},50]}]}}),
        json!({"gt":[{"price":{"symbol":"SPY"}},400]}),
        // One stock's price against another's moves with either's splits.
        json!({"gt":[{"price":{}},{"price":{"symbol":"SPY"}}]}),
    ] {
        let e = when(stocks.clone(), c.clone());
        assert_eq!(e.len(), 1, "{c} gave {e:?}");
        assert!(e[0].path.starts_with("rules[0].when."), "{}", e[0].path);
        assert!(
            e[0].message.contains("splits that came later"),
            "{}",
            e[0].message
        );
    }
}

#[test]
fn relative_price_rules_stay_legal() {
    for c in [
        json!({"lt":[{"price":{}},{"sma":{"period":200}}]}),
        json!({"gt":[{"price":{}},{"mul":[{"highest":{"period":50}},0.95]}]}),
        json!({"gt":[{"div":[{"price":{}},{"sma":{"period":50}}]},1.05]}),
        json!({"crosses_above":[{"macd":{"line":"histogram"}},0]}),
        json!({"gt":[{"sub":[{"price":{}},{"sma":{"period":20}}]},{"mul":[{"atr":{"period":14}},2]}]}),
        json!({"gt":[{"div":[{"atr":{"period":14}},{"price":{}}]},0.02]}),
        json!({"gt":[{"volume":{}},{"mul":[{"volume_sma":{"period":20}},2]}]}),
        // Dollar volume is the same before and after a split.
        json!({"gt":[{"mul":[{"price":{}},{"volume":{}}]},10000000]}),
        json!({"lt":[{"rsi":{"period":14}},30]}),
        json!({"gt":[{"price":{"symbol":"SPY"}},{"sma":{"period":200,"symbol":"SPY"}}]}),
    ] {
        let e = when(json!(["AAPL", "NVDA"]), c.clone());
        assert!(e.is_empty(), "{c} gave {e:?}");
    }
    assert!(
        when(
            json!(["BTC/USD", "ETH/USD"]),
            json!({"lt":[{"price":{}},10000]})
        )
        .is_empty()
    );
}

#[test]
fn ranking_stocks_by_price_is_rejected() {
    let rank = |top: usize, by: Value| {
        errors(json!({"name":"r","universe":{"symbols":["AAPL","NVDA"]},"rules":[
            {"when":{"schedule":"monthly"},"then":{"rebalance":{"top":top,"by":by,"order":"lowest"}}}]}))
        .len()
    };
    assert_eq!(rank(1, json!({"price":{}})), 1);
    assert_eq!(rank(1, json!({"return":{"period":90}})), 0);
    // Holding everything, so the order doesn't matter.
    assert_eq!(rank(2, json!({"price":{}})), 0);
}

// ---- K13: trades and dead symbols ----

#[test]
fn selling_in_slices_is_one_trade_and_open_losses_show() {
    let m = market(vec![
        ("GOOD", flat(&every_day(100), |i| 100.0 + i as f64)),
        ("BAD", flat(&every_day(100), |i| 100.0 - 0.6 * i as f64)),
    ]);
    let s = strategy(
        json!({"name":"o","universe":{"symbols":["GOOD","BAD"]},"rules":[
        {"when":{"all":[{"schedule":"quarterly"},{"lt":[{"return":{"period":1}},50]}]},"then":{"buy":{"percent_of_portfolio":50}}},
        {"when":{"gte":[{"position_return":{}},90]},"then":{"sell":{}}},
        {"when":{"gt":[{"position_return":{}},40]},"then":{"sell":{"percent_of_position":10}}}]}),
    );
    let start = T0 + DAY;
    let r = backtest::run(&s, &m, &free(start, T0 + 99 * DAY, "GOOD")).unwrap();
    let sells = r.fills.iter().filter(|f| f.side == Side::Sell).count();
    assert!(sells > 10, "{sells} sells");
    assert_eq!(r.trades.len(), 1);
    let t = &r.trades[0];
    assert_eq!((t.symbol.as_str(), t.exits), ("GOOD", sells));
    assert_eq!(r.metrics.trades, 1);
    assert_eq!(r.metrics.open_positions, 1);
    assert!(r.metrics.open_pnl < -25_000.0, "{}", r.metrics.open_pnl);
    // Closed and open profit together explain the whole result.
    let explained = t.pnl + r.metrics.open_pnl;
    assert!((explained - (r.final_equity - r.initial_cash)).abs() < 1e-6);
}

#[test]
fn a_symbol_whose_data_ends_is_sold_at_a_discount() {
    let m = market(vec![
        ("DEAD", flat(&every_day(100), |_| 100.0)),
        ("LIVE", flat(&every_day(400), |_| 100.0)),
    ]);
    let s = strategy(
        json!({"name":"d","universe":{"symbols":["DEAD","LIVE"]},"rules":[
        {"when":{"schedule":"daily"},"then":{"buy":{"percent_of_portfolio":50}}}]}),
    );
    let cfg = free(T0, T0 + 399 * DAY, "LIVE");
    let r = backtest::run(&s, &m, &cfg).unwrap();
    assert_eq!(r.trades.len(), 1);
    assert_eq!(r.trades[0].exit_reason, "data ended");
    assert!(
        (r.trades[0].pnl + 5_000.0).abs() < 1e-6,
        "{}",
        r.trades[0].pnl
    );
    assert!(
        r.warnings
            .iter()
            .any(|w| w.contains("DEAD's data ends on 2024-04-09")),
        "{:?}",
        r.warnings
    );
    let r = backtest::run(
        &s,
        &m,
        &BacktestConfig {
            delist_haircut_pct: 100.0,
            ..cfg
        },
    )
    .unwrap();
    assert!((r.final_equity - 50_000.0).abs() < 1e-6);
}

// ---- K10: fairer comparisons ----

#[test]
fn results_compare_with_the_universe_itself_and_with_random_picks() {
    let names = ["WINA", "WINB", "WINC", "WIND"];
    let days = weekdays(1000);
    // Four names that all happened to do well, as any list written today would.
    let mut series: Vec<(&str, Vec<Bar>)> = names
        .iter()
        .enumerate()
        .map(|(i, s)| (*s, walk(&days, 60 + i as u64, 0.0012, 0.015)))
        .collect();
    series.push(("SPY", walk(&days, 70, 0.0002, 0.008)));
    let m = market(series);
    let s = strategy(json!({"name":"worst","universe":{"symbols":names},"rules":[
        {"when":{"schedule":"monthly"},"then":{"rebalance":{"top":2,"by":{"return":{"period":60}},"order":"lowest"}}}]}));
    let cfg = BacktestConfig {
        random_runs: 50,
        ..BacktestConfig::new(T0 + 100 * DAY, T0 + 999 * DAY)
    };
    let r = backtest::run(&s, &m, &cfg).unwrap();
    let spy = r.benchmark.as_ref().unwrap();
    assert_eq!(spy.symbol, "SPY");
    assert_eq!(r.equal_weight.equity.len(), r.equity.len());
    assert!(r.equal_weight.metrics.cagr_pct > spy.metrics.cagr_pct + 5.0);
    assert!(
        r.warnings
            .iter()
            .any(|w| w.contains("knowing how it turned out")),
        "{:?}",
        r.warnings
    );
    assert_eq!(r.evidence_benchmark, backtest::EQUAL_WEIGHT);
    let random = r.random_selection.unwrap();
    assert_eq!(random.runs, 50);
    assert!(random.beats_pct < 100.0 && random.median_return_pct > 0.0);
    assert_eq!(r.returns.strategy.len(), r.equity.len() - 1);
    assert_eq!(r.returns.equal_weight.len(), r.returns.t.len());
}

#[test]
fn holding_everything_equally_matches_its_own_benchmark() {
    let days = weekdays(500);
    let m = market(vec![
        ("AAA", walk(&days, 80, 0.0003, 0.01)),
        ("BBB", walk(&days, 81, 0.0003, 0.01)),
    ]);
    let s = strategy(
        json!({"name":"ew","universe":{"symbols":["AAA","BBB"]},"rules":[
        {"when":{"schedule":"monthly"},"then":{"rebalance":{"top":2,"by":{"price":{}}}}}]}),
    );
    let r = backtest::run(
        &s,
        &m,
        &BacktestConfig {
            benchmark: Some("AAA".into()),
            ..BacktestConfig::new(T0, days[days.len() - 1])
        },
    )
    .unwrap();
    assert_eq!(
        r.final_equity.to_bits(),
        r.equal_weight.equity.last().unwrap().v.to_bits()
    );
}

// ---- unknown values and never-trading candidates ----

#[test]
fn not_of_an_unknown_value_stays_unknown() {
    let run = |bars: i64, c: Value| {
        let m = market(vec![("NEW", flat(&every_day(bars), |i| 100.0 + i as f64))]);
        let s = strategy(json!({"name":"n","universe":{"symbols":["NEW"]},"rules":[
            {"when":c,"then":{"buy":{"percent_of_portfolio":100}}}]}));
        backtest::run(&s, &m, &free(T0, T0 + (bars - 1) * DAY, "NEW"))
            .unwrap()
            .fills
            .first()
            .map(|f| (f.t - T0) / DAY)
    };
    let below = json!({"lt":[{"price":{}},{"sma":{"period":50}}]});
    assert_eq!(run(40, json!({"not":below})), None);
    // Known from the 50th bar, so the order fills on the 51st.
    assert_eq!(run(80, json!({"not":below})), Some(50));
    // A known answer settles `any` and `all` whatever the unknown turns out to be.
    let sure = json!({"gt":[{"price":{}},{"mul":[{"price":{}},0.5]}]});
    assert_eq!(run(40, json!({"any":[below, sure]})), Some(1));
    assert_eq!(
        run(40, json!({"not":{"all":[below, {"not":sure}]}})),
        Some(1)
    );
    assert_eq!(run(40, json!({"not":{"any":[below, {"not":sure}]}})), None);
}

#[test]
fn never_trading_does_not_win_a_search() {
    let m = market(vec![("DN/USD", walk(&every_day(1200), 90, -0.002, 0.01))]);
    let s = strategy(
        json!({"name":"n","universe":{"symbols":["DN/USD"]},"rules":[
        {"when":{"gt":[{"rsi":{"period":5}},50]},"then":{"buy":{"percent_of_portfolio":100}}},
        {"when":{"lt":[{"rsi":{"period":5}},30]},"then":{"sell":{}}}]}),
    );
    let spec: OptimizeSpec = serde_json::from_value(json!({"params":[
        {"path":"rules[0].when.gt[1]","values":[101, 50, 60]}]}))
    .unwrap();
    let r = optimize::optimize(&s, &m, &free(T0, T0 + 1199 * DAY, "DN/USD"), &spec).unwrap();
    assert_eq!(r.never_traded, 1);
    assert!(
        r.folds.iter().all(|f| f.values[0] != json!(101)),
        "{:?}",
        r.folds
    );
    assert!(r.suggested.values[0] != json!(101));
    assert!(r.surface[2].score.is_none());
}

// ---- K14: results name their inputs ----

#[test]
fn results_identify_the_strategy_the_engine_and_the_data() {
    let days = every_day(200);
    let base = walk(&days, 95, 0.0, 0.01);
    let m = market(vec![("AAA", base.clone())]);
    let doc = |name: &str, period: u32| {
        strategy(json!({"name":name,"universe":{"symbols":["AAA"]},"rules":[
            {"when":{"gt":[{"price":{}},{"sma":{"period":period}}]},"then":{"buy":{"percent_of_portfolio":100}}}]}))
    };
    let cfg = free(T0 + 30 * DAY, T0 + 199 * DAY, "AAA");
    let r = backtest::run(&doc("one", 20), &m, &cfg).unwrap();
    assert_eq!(r.strategy_hash.len(), 64);
    assert_eq!(r.strategy_hash, doc("renamed", 20).hash());
    assert_ne!(r.strategy_hash, doc("one", 21).hash());
    assert!(r.engine_version.starts_with(env!("CARGO_PKG_VERSION")));
    assert_eq!(r.engine_version, provenance::engine_version());
    let config = serde_json::to_value(&r.config).unwrap();
    for key in [
        "start",
        "end",
        "initial_cash",
        "slippage_bps",
        "stock_fee_bps",
        "crypto_fee_bps",
        "benchmark",
        "delist_haircut_pct",
        "trials",
    ] {
        assert!(!config[key].is_null(), "{key} missing from {config}");
    }

    let changed = |i: usize| {
        let mut bars = base.clone();
        bars[i].v += 1.0;
        let m = Market::new(HashMap::from([("AAA".to_string(), bars)]));
        backtest::run(&doc("one", 20), &m, &cfg).unwrap().data_hash
    };
    assert_ne!(r.data_hash, changed(50));
    let short = BacktestConfig {
        end: T0 + 150 * DAY,
        ..cfg.clone()
    };
    let a = backtest::run(&doc("one", 20), &m, &short)
        .unwrap()
        .data_hash;
    let mut later = base.clone();
    later[180].c += 5.0;
    let b = backtest::run(&doc("one", 20), &market(vec![("AAA", later)]), &short)
        .unwrap()
        .data_hash;
    assert_eq!(a, b, "bars after the period aren't inputs");
}

//! Does the protocol work? Send a simulated researcher through it many times, on prices with
//! nothing to find and on prices with something to find, and count the verdicts.
//!
//! The quick tests run a few worlds. For the real rates:
//!
//! ```sh
//! cargo test --release -p kestrel-core --test protocol -- --ignored --nocapture
//! ```

mod common;

use std::collections::HashMap;

use common::*;
use kestrel_core::bar::{Bar, DAY};
use kestrel_core::optimize::{self, OptimizeSpec};
use kestrel_core::research::{self, Windows};
use kestrel_core::rng::Rng;
use kestrel_core::verdict::{Outcome, WalkForwardSummary};
use kestrel_core::{BacktestConfig, Market};
use rayon::prelude::*;
use serde_json::{Value, json};

const NAMES: [&str; 4] = ["AAA", "BBB", "CCC", "DDD"];
const YEARS: i64 = 10;

/// Four stocks that follow a market and also wander on their own. `edge` is the size of a hidden
/// trend in each stock's own return, as an annual rate, that lasts a couple of months before it
/// changes. With no edge there's nothing in past prices about future ones.
fn world(seed: u64, market_drift: f64, edge: f64) -> Market {
    let mut rng = Rng::new(seed);
    let days = weekdays(YEARS * 365 + 300);
    let mut series: HashMap<String, Vec<Bar>> = HashMap::new();
    let mut price = [100.0f64; 5];
    let mut trend = [0.0f64; 4];
    let decay: f64 = 1.0 - 1.0 / 45.0;
    for t in days {
        let common = market_drift / 252.0 + 0.010 * rng.normal();
        for (i, p) in price.iter_mut().enumerate() {
            let r = if i == 4 {
                common
            } else {
                trend[i] = decay * trend[i] + (1.0 - decay * decay).sqrt() * rng.normal();
                common + edge / 252.0 * trend[i] + 0.012 * rng.normal() - 0.012 * 0.012 / 2.0
            };
            let o = *p;
            *p *= (r - 0.00005).exp();
            let name = if i == 4 { "SPY" } else { NAMES[i] };
            series.entry(name.into()).or_default().push(Bar {
                t,
                o,
                h: o.max(*p),
                l: o.min(*p),
                c: *p,
                v: 1.0,
            });
        }
    }
    Market::new(series)
}

fn ideas() -> Vec<(Value, Value)> {
    vec![
        (
            json!([{"when":{"schedule":"monthly"},"then":{"rebalance":{"top":2,"by":{"return":{"period":60}}}}}]),
            json!([{"path":"rules[0].then.rebalance.by.return.period","values":[20,30,40,60,90,120]},
                   {"path":"rules[0].then.rebalance.top","values":[1,2,3]}]),
        ),
        (
            json!([{"when":{"gt":[{"sma":{"period":20}},{"sma":{"period":100}}]},"then":{"buy":{"percent_of_portfolio":25}}},
                   {"when":{"lt":[{"sma":{"period":20}},{"sma":{"period":100}}]},"then":{"sell":{}}}]),
            json!([{"path":"rules[0].when.gt[0].sma.period","values":[5,10,20,30]},
                   {"path":"rules[0].when.gt[1].sma.period","values":[60,100,150,200]}]),
        ),
        (
            json!([{"when":{"lt":[{"rsi":{"period":14}},35]},"then":{"buy":{"percent_of_portfolio":25}}},
                   {"when":{"gt":[{"rsi":{"period":14}},65]},"then":{"sell":{}}}]),
            json!([{"path":"rules[0].when.lt[1]","values":[25,30,35,40]},
                   {"path":"rules[1].when.gt[1]","values":[55,60,65,70]}]),
        ),
    ]
}

#[derive(Clone, Copy, PartialEq)]
enum Researcher {
    /// Tunes three ideas and takes the best-looking one to the final test.
    Tuner,
    /// Writes down one momentum rule beforehand and tests it as is.
    OneShot,
}

/// The verdict, and the Sharpe of the strategy's lead over its benchmark in the final test.
fn verdict(m: &Market, who: Researcher) -> (Outcome, f64) {
    let start = T0 + 300 * DAY;
    let windows: Windows = research::reserve(start, start + YEARS * 365 * DAY - DAY).unwrap();
    let doc =
        |rules: &Value| strategy(json!({"name":"x","universe":{"symbols":NAMES},"rules":rules}));
    let mut cfg = BacktestConfig::new(windows.start, windows.research_end);
    let (chosen, walk_forward) = match who {
        Researcher::OneShot => (doc(&ideas()[0].0), None),
        Researcher::Tuner => {
            let runs: Vec<_> = ideas()
                .iter()
                .map(|(rules, params)| {
                    let spec: OptimizeSpec =
                        serde_json::from_value(json!({"params":params})).unwrap();
                    optimize::optimize(&doc(rules), m, &cfg, &spec).unwrap()
                })
                .collect();
            cfg.trials = runs.iter().map(|r| r.strategy_hashes.len()).sum();
            let best = runs
                .into_iter()
                .max_by(|a, b| {
                    a.suggested
                        .metrics
                        .sharpe
                        .total_cmp(&b.suggested.metrics.sharpe)
                })
                .unwrap();
            let o = &best.out_of_sample;
            let summary = WalkForwardSummary::from(o);
            (best.suggested.strategy, Some(summary))
        }
    };
    let r = research::final_test(&chosen, m, &cfg, windows, walk_forward).unwrap();
    (
        r.verdict.outcome,
        r.final_test.evidence.excess_sharpe.unwrap(),
    )
}

struct Tally {
    worth: usize,
    unproven: usize,
    not_worth: usize,
    /// Averaged over runs, this is the size of edge there really was to find.
    mean_lead: f64,
}

fn tally(seeds: std::ops::Range<u64>, drift: f64, edge: f64, who: Researcher) -> Tally {
    let outcomes: Vec<(Outcome, f64)> = seeds
        .into_par_iter()
        .map(|seed| verdict(&world(seed, drift, edge), who))
        .collect();
    let n = |o| outcomes.iter().filter(|x| x.0 == o).count();
    Tally {
        worth: n(Outcome::WorthPursuing),
        unproven: n(Outcome::NotProven),
        not_worth: n(Outcome::NotWorthPursuing),
        mean_lead: outcomes.iter().map(|x| x.1).sum::<f64>() / outcomes.len() as f64,
    }
}

#[test]
fn noise_does_not_pass() {
    for (drift, who) in [(0.0, Researcher::Tuner), (0.08, Researcher::OneShot)] {
        let t = tally(0..8, drift, 0.0, who);
        assert_eq!(t.worth, 0);
    }
}

#[test]
fn a_real_edge_can_pass() {
    let t = tally(0..6, 0.08, 1.0, Researcher::Tuner);
    assert!(t.worth >= 1, "found {} of 6", t.worth);
}

/// 95% Wilson interval for a proportion, in percent.
fn wilson(k: usize, n: usize) -> (f64, f64) {
    let (k, n, z) = (k as f64, n as f64, 1.96f64);
    let p = k / n;
    let mid = (p + z * z / (2.0 * n)) / (1.0 + z * z / n);
    let half = z / (1.0 + z * z / n) * (p * (1.0 - p) / n + z * z / (4.0 * n * n)).sqrt();
    ((mid - half).max(0.0) * 100.0, (mid + half) * 100.0)
}

#[test]
#[ignore = "measures the rates; about a minute with --release"]
fn measured_rates() {
    use Researcher::*;
    println!(
        "{:<38} {:>5} {:>9} {:>17} {:>9} {:>10} {:>10}",
        "world, researcher",
        "runs",
        "worth it",
        "95% interval",
        "unproven",
        "not worth",
        "true lead"
    );
    for (name, drift, edge, who, n) in [
        ("no edge, flat market, one rule", 0.0, 0.0, OneShot, 2000),
        ("no edge, rising market, one rule", 0.08, 0.0, OneShot, 2000),
        ("no edge, flat market, tunes 50", 0.0, 0.0, Tuner, 300),
        ("no edge, rising market, tunes 50", 0.08, 0.0, Tuner, 300),
        ("weak edge, rising market, tunes 50", 0.08, 0.3, Tuner, 100),
        ("clear edge, rising market, tunes 50", 0.08, 0.6, Tuner, 100),
        (
            "strong edge, rising market, tunes 50",
            0.08,
            1.0,
            Tuner,
            200,
        ),
        (
            "clear edge, rising market, one rule",
            0.08,
            0.6,
            OneShot,
            200,
        ),
    ] {
        let t = tally(10_000..10_000 + n as u64, drift, edge, who);
        let (lo, hi) = wilson(t.worth, n);
        println!(
            "{name:<38} {n:>5} {:>8.1}% {lo:>8.1}% to {hi:>4.1}% {:>8.1}% {:>9.1}% {:>10.2}",
            t.worth as f64 / n as f64 * 100.0,
            t.unproven as f64 / n as f64 * 100.0,
            t.not_worth as f64 / n as f64 * 100.0,
            t.mean_lead,
        );
    }
}

//! Checks a published trading claim against what happened after it was published.
//!
//! The author couldn't have fitted those days, so there's no holdout to reserve and no tuning to
//! count: the rules are the published ones and the whole period is the test. `claims/README.md`
//! sets out the method, which was fixed before any result was seen.

use serde::{Deserialize, Serialize};

use crate::backtest::{BacktestResult, Benchmark, Point, Side, daily_returns};
use crate::eval::Market;
use crate::metrics;
use crate::strategy::Strategy;

/// One-sided confidence needed to say a claim held up.
pub const CONFIDENCE: f64 = 0.95;
/// Fewer buys and sells than this can't show a claim held up, however good the return.
pub const MIN_FILLS: usize = 40;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Claim {
    pub id: String,
    pub name: String,
    /// What people say it does, in a sentence.
    pub claim: String,
    pub source: String,
    /// When it was published, as precisely as we know.
    pub published: String,
    /// First day of the test, YYYY-MM-DD: after publication, and once the indicators have warmed up.
    pub start: String,
    /// What it's compared with: holding this instead.
    pub benchmark: String,
    /// Where our version differs from the published one.
    pub differences: Vec<String>,
    pub strategy: Strategy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    HeldUp,
    CantTell,
    FellShort,
}

/// Everything is a yearly rate or a percentage. Sharpe ratios are of the return above cash.
#[derive(Debug, Clone, Serialize)]
pub struct ClaimResult {
    pub outcome: Outcome,
    pub start: i64,
    pub end: i64,
    pub strategy: Summary,
    pub benchmark: Summary,
    /// Yearly return beyond what the strategy's exposure to the benchmark explains.
    pub alpha_pct: f64,
    pub alpha_ci95: [f64; 2],
    pub beta: f64,
    /// Chance of an alpha this high if the true one is zero, after as many tries as there were.
    pub p_value: f64,
    pub fills: usize,
    /// Share of the account in cash on an average day.
    pub cash_pct: f64,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Summary {
    pub total_return_pct: f64,
    pub cagr_pct: f64,
    pub sharpe: f64,
    pub max_drawdown_pct: f64,
}

/// Growth of 1, with idle cash earning the bill rate.
#[derive(Debug, Clone, Serialize)]
pub struct Curves {
    pub strategy: Vec<Point>,
    pub benchmark: Vec<Point>,
}

/// Judges a finished backtest against holding `benchmark`. `cash` is the symbol of a Treasury bill
/// fund: idle money earns its return, and ratios are measured above it, for the strategy and the
/// benchmark alike.
///
/// `tries` is how many versions have been looked at, this one included. The best of many looks good
/// by luck, so the p-value becomes the chance that at least one of that many would do this well
/// (Sidak's correction, which assumes the tries are independent and so errs on the strict side).
pub fn judge(
    r: &BacktestResult,
    benchmark: &Benchmark,
    market: &Market,
    cash: &str,
    tries: usize,
) -> Result<(ClaimResult, Curves), String> {
    let bills: Vec<f64> = r
        .equity
        .windows(2)
        .map(|w| {
            let at = |t| market.close_at(cash, t);
            match (at(w[0].t), at(w[1].t)) {
                (Some(a), Some(b)) => Ok(b / a - 1.0),
                _ => Err(format!("no {cash} data on {}", w[0].t)),
            }
        })
        .collect::<Result<_, _>>()?;

    let idle = idle_share(r);
    let strategy: Vec<f64> = daily_returns(&r.equity)
        .iter()
        .zip(&idle)
        .zip(&bills)
        .map(|((own, idle), bill)| own + idle * bill)
        .collect();
    let holding = daily_returns(&benchmark.equity);
    let above = |xs: &[f64]| -> Vec<f64> { xs.iter().zip(&bills).map(|(x, b)| x - b).collect() };
    let (own, held) = (above(&strategy), above(&holding));

    let per_year = metrics::per_year(&r.equity);
    let model = tape_stats::market_model(&own, &held, tape_stats::newey_west_lags(own.len()))
        .ok_or("the returns never vary, so there's nothing to judge")?;
    let interval = model.alpha_interval(CONFIDENCE);
    let yearly_pct = |x: f64| x * per_year * 100.0;
    let sharpe = |xs: &[f64]| {
        tape_stats::sharpe(xs).map_or(0.0, |s| tape_stats::annualize_sharpe(s, per_year))
    };
    let summary = |returns: &[f64], above: &[f64]| {
        let curve = compound(&r.equity, returns);
        let m = metrics::compute(&curve, &[], 1.0);
        let summary = Summary {
            total_return_pct: m.total_return_pct,
            cagr_pct: m.cagr_pct,
            sharpe: sharpe(above),
            max_drawdown_pct: m.max_drawdown_pct,
        };
        (summary, curve)
    };
    let ((mine, my_curve), (theirs, their_curve)) =
        (summary(&strategy, &own), summary(&holding, &held));
    let single = tape_stats::norm_cdf(model.alpha_t());
    let p_value = if tries > 1 {
        1.0 - single.powf(tries as f64)
    } else {
        1.0 - single
    };
    let result = ClaimResult {
        outcome: outcome(&mine, &theirs, model.alpha, p_value, r.fills.len()),
        start: r.start,
        end: r.end,
        strategy: mine,
        benchmark: theirs,
        alpha_pct: yearly_pct(model.alpha),
        alpha_ci95: [yearly_pct(interval.low), yearly_pct(interval.high)],
        beta: model.beta,
        p_value,
        fills: r.fills.len(),
        cash_pct: idle.iter().sum::<f64>() / idle.len().max(1) as f64 * 100.0,
        warnings: r.warnings.clone(),
    };
    let curves = Curves {
        strategy: my_curve,
        benchmark: their_curve,
    };
    Ok((result, curves))
}

fn outcome(mine: &Summary, theirs: &Summary, alpha: f64, p: f64, fills: usize) -> Outcome {
    let better_ratio = mine.sharpe > theirs.sharpe;
    if better_ratio && p < 1.0 - CONFIDENCE && fills >= MIN_FILLS {
        Outcome::HeldUp
    } else if !better_ratio && mine.total_return_pct < theirs.total_return_pct && alpha <= 0.0 {
        Outcome::FellShort
    } else {
        Outcome::CantTell
    }
}

/// Share of the account in cash at each close but the last: what the next day's bill return
/// applies to.
fn idle_share(r: &BacktestResult) -> Vec<f64> {
    let mut cash = r.initial_cash;
    let mut fills = r.fills.iter().peekable();
    r.equity[..r.equity.len() - 1]
        .iter()
        .map(|p| {
            while let Some(f) = fills.next_if(|f| f.t <= p.t) {
                let gross = f.qty * f.price;
                cash += match f.side {
                    Side::Buy => -gross - f.fee,
                    Side::Sell => gross - f.fee,
                };
            }
            (cash / p.v).clamp(0.0, 1.0)
        })
        .collect()
}

fn compound(dates: &[Point], returns: &[f64]) -> Vec<Point> {
    let mut out = dates.to_vec();
    out[0].v = 1.0;
    for (i, x) in returns.iter().enumerate() {
        out[i + 1].v = out[i].v * (1.0 + x);
    }
    out
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::backtest::{self, BacktestConfig};
    use crate::bar::{Bar, DAY};
    use crate::strategy;
    use serde_json::json;

    const T0: i64 = 1_600_000_000 / DAY * DAY;

    fn bars(n: i64, price: impl Fn(i64) -> f64) -> Vec<Bar> {
        (0..n)
            .map(|i| {
                let c = price(i);
                let o = price((i - 1).max(0));
                Bar {
                    t: T0 + i * DAY,
                    o,
                    h: o.max(c),
                    l: o.min(c),
                    c,
                    v: 1e6,
                }
            })
            .collect()
    }

    fn market(n: i64) -> Market {
        Market::new(HashMap::from([
            (
                "SPY".into(),
                bars(n, |i| {
                    100.0 * (1.0 + 0.0004 * i as f64) + 3.0 * (i as f64).sin()
                }),
            ),
            // One basis point a day.
            ("BIL".into(), bars(n, |i| 90.0 * 1.0001_f64.powi(i as i32))),
        ]))
    }

    fn check(strategy: serde_json::Value, n: i64) -> ClaimResult {
        let s = strategy::parse(strategy).unwrap();
        let market = market(n);
        let mut cfg = BacktestConfig::new(T0, T0 + (n - 1) * DAY);
        cfg.slippage_bps = 0.0;
        let r = backtest::run(&s, &market, &cfg).unwrap();
        judge(&r, r.benchmark.as_ref().unwrap(), &market, "BIL", 1)
            .unwrap()
            .0
    }

    #[test]
    fn every_extra_try_raises_the_bar() {
        let s = strategy::parse(
            json!({"name":"winter","universe":{"symbols":["SPY"]},"rules":[
            {"when":{"lte":[{"month":{}},6]},"then":{"buy":{"percent_of_portfolio":100}}},
            {"when":{"gt":[{"month":{}},6]},"then":{"sell":{}}}]}),
        )
        .unwrap();
        let market = market(500);
        let cfg = BacktestConfig::new(T0, T0 + 499 * DAY);
        let r = backtest::run(&s, &market, &cfg).unwrap();
        let p = |tries| {
            judge(&r, &r.equal_weight, &market, "BIL", tries)
                .unwrap()
                .0
                .p_value
        };
        let once = p(1);
        assert!((p(2) - (1.0 - (1.0 - once).powi(2))).abs() < 1e-12);
        assert!(once > 0.0 && once < p(3) && p(3) < p(6), "{once}");
    }

    #[test]
    fn curves_match_the_totals() {
        let s = strategy::parse(
            json!({"name":"hold","universe":{"symbols":["SPY"]},"rules":[
            {"when":{"schedule":"daily"},"then":{"buy":{"percent_of_portfolio":100}}}]}),
        )
        .unwrap();
        let market = market(400);
        let cfg = BacktestConfig::new(T0, T0 + 399 * DAY);
        let r = backtest::run(&s, &market, &cfg).unwrap();
        let (result, curves) = judge(&r, &r.equal_weight, &market, "BIL", 1).unwrap();
        for (curve, summary) in [
            (&curves.strategy, &result.strategy),
            (&curves.benchmark, &result.benchmark),
        ] {
            assert_eq!(curve.len(), r.equity.len());
            let total = (curve.last().unwrap().v - 1.0) * 100.0;
            assert!((total - summary.total_return_pct).abs() < 1e-9);
        }
    }

    #[test]
    fn idle_cash_earns_the_bill_rate() {
        // Buys a sliver on day one, so nearly everything sits in cash.
        let r = check(
            json!({"name":"idle","universe":{"symbols":["SPY"]},"rules":[
                {"when":{"schedule":"daily"},"then":{"buy":{"amount":100}}}]}),
            366,
        );
        assert!(r.cash_pct > 99.0, "{r:?}");
        let bills = (1.0001_f64.powi(365) - 1.0) * 100.0;
        assert!((r.strategy.total_return_pct - bills).abs() < 0.1, "{r:?}");
    }

    #[test]
    fn holding_the_benchmark_never_holds_up() {
        let r = check(
            json!({"name":"hold","universe":{"symbols":["SPY"]},"rules":[
                {"when":{"schedule":"daily"},"then":{"buy":{"percent_of_portfolio":100}}}]}),
            800,
        );
        assert!((r.beta - 1.0).abs() < 0.01, "{r:?}");
        assert!(r.alpha_pct.abs() < 0.5, "{r:?}");
        assert_ne!(r.outcome, Outcome::HeldUp);
    }

    #[test]
    fn the_three_outcomes() {
        let s = |total, sharpe| Summary {
            total_return_pct: total,
            cagr_pct: 0.0,
            sharpe,
            max_drawdown_pct: 0.0,
        };
        let (good, bad) = (s(200.0, 1.0), s(100.0, 0.5));
        assert_eq!(outcome(&good, &bad, 0.1, 0.01, 100), Outcome::HeldUp);
        assert_eq!(outcome(&good, &bad, 0.1, 0.20, 100), Outcome::CantTell);
        assert_eq!(outcome(&good, &bad, 0.1, 0.01, 10), Outcome::CantTell);
        assert_eq!(outcome(&bad, &good, -0.1, 0.90, 100), Outcome::FellShort);
        // Lower return but a better ratio is a trade-off, not a failure.
        assert_eq!(
            outcome(&s(100.0, 1.0), &s(200.0, 0.8), -0.1, 0.6, 100),
            Outcome::CantTell
        );
    }

    #[test]
    fn months_can_be_used_in_rules() {
        let r = check(
            json!({"name":"winter","universe":{"symbols":["SPY"]},"rules":[
                {"when":{"any":[{"gte":[{"month":{}},11]},{"lte":[{"month":{}},4]}]},
                 "then":{"buy":{"percent_of_portfolio":100}}},
                {"when":{"all":[{"gte":[{"month":{}},5]},{"lte":[{"month":{}},10]}]},
                 "then":{"sell":{}}}]}),
            1000,
        );
        assert!((40.0..60.0).contains(&r.cash_pct), "{r:?}");
        assert!((4..=7).contains(&r.fills), "{r:?}");
    }
}

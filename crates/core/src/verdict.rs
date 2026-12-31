//! The verdict on an idea, worked out from fixed rules. Nothing the model says can change it.
//!
//! *Worth pursuing* needs every check below to pass. *Not worth pursuing* needs evidence against
//! the idea in both periods. Everything else is *Not proven*, which is where most ideas belong:
//! a year or two of unseen data can rule a bad idea out far more easily than it can prove a good
//! one. `docs/method.md` explains the thresholds.

use serde::{Deserialize, Serialize};

use crate::backtest::{BacktestResult, Benchmark};
use crate::optimize::OutOfSample;
use crate::research::Consistency;

/// Bump when a rule or threshold changes, so stored verdicts say which rules made them.
pub const RULES_VERSION: u32 = 1;

/// Share of the research period's folds that must beat equal weight.
pub const MIN_CONSISTENT_FOLDS: f64 = 0.6;
/// One-sided confidence that the strategy beats the harder benchmark.
pub const MIN_CONFIDENCE_RESEARCH: f64 = 0.95;
pub const MIN_CONFIDENCE_FINAL: f64 = 0.80;
pub const MIN_TRADES_RESEARCH: usize = 30;
pub const MIN_TRADES_FINAL: usize = 5;
pub const MIN_FINAL_DAYS: i64 = 360;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    WorthPursuing,
    NotProven,
    NotWorthPursuing,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Check {
    pub id: String,
    pub label: String,
    pub passed: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Verdict {
    pub outcome: Outcome,
    /// "Worth pursuing", "Not proven" or "Not worth pursuing".
    pub label: String,
    pub summary: String,
    pub checks: Vec<Check>,
    pub rules_version: u32,
}

/// How a parameter search on this idea did out of sample.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WalkForwardSummary {
    pub folds: usize,
    pub folds_beating_equal_weight: usize,
    pub return_pct: f64,
    pub sharpe: f64,
    pub equal_weight_return_pct: f64,
    pub equal_weight_sharpe: f64,
}

impl From<&OutOfSample> for WalkForwardSummary {
    fn from(o: &OutOfSample) -> Self {
        WalkForwardSummary {
            folds: o.folds,
            folds_beating_equal_weight: o.folds_beating_equal_weight,
            return_pct: o.metrics.total_return_pct,
            sharpe: o.metrics.sharpe,
            equal_weight_return_pct: o.equal_weight.metrics.total_return_pct,
            equal_weight_sharpe: o.equal_weight.metrics.sharpe,
        }
    }
}

pub fn judge(
    research: &BacktestResult,
    final_test: &BacktestResult,
    consistency: &Consistency,
    walk_forward: Option<&WalkForwardSummary>,
) -> Verdict {
    let mut checks = Vec::new();
    let mut check = |id: &str, label: String, passed: bool, detail: String| {
        checks.push(Check {
            id: id.into(),
            label,
            passed,
            detail,
        });
    };

    // Which benchmarks it trailed in the final test, by position.
    let mut trailed = Vec::new();
    let benchmarks = |r: &BacktestResult| -> Vec<Benchmark> {
        r.benchmark
            .iter()
            .chain([&r.equal_weight])
            .cloned()
            .collect()
    };
    for (i, b) in benchmarks(final_test).iter().enumerate() {
        let own = b.symbol == crate::backtest::EQUAL_WEIGHT;
        let (beat, behind) = compare(final_test, b);
        if behind {
            trailed.push(i);
        }
        check(
            if own {
                "beats_equal_weight"
            } else {
                "beats_market"
            },
            if own {
                "Beats its own symbols held equally in the final test".into()
            } else {
                format!("Beats {} in the final test", b.symbol)
            },
            beat,
            format!(
                "returned {:+.1}% at a Sharpe of {:.2}, against {:+.1}% and {:.2}",
                final_test.metrics.total_return_pct,
                final_test.metrics.sharpe,
                b.metrics.total_return_pct,
                b.metrics.sharpe
            ),
        );
    }
    let trailed_twice = benchmarks(research)
        .iter()
        .enumerate()
        .any(|(i, b)| trailed.contains(&i) && compare(research, b).1);

    let share = consistency.beating as f64 / consistency.folds.len().max(1) as f64;
    let tuned_ok = walk_forward.is_none_or(|w| {
        w.return_pct > w.equal_weight_return_pct
            && w.sharpe > w.equal_weight_sharpe
            && w.folds_beating_equal_weight * 2 >= w.folds
    });
    let mut detail = format!(
        "beat equal weight in {} of {} stretches of the research period (needs {:.0}%)",
        consistency.beating,
        consistency.folds.len(),
        MIN_CONSISTENT_FOLDS * 100.0
    );
    if let Some(w) = walk_forward {
        detail.push_str(&format!(
            "; tuning it walk-forward returned {:+.1}% out of sample against {:+.1}% for equal weight, ahead in {} of {} folds",
            w.return_pct, w.equal_weight_return_pct, w.folds_beating_equal_weight, w.folds
        ));
    }
    check(
        "consistent",
        "Works across the research period, not just in one part of it".into(),
        share >= MIN_CONSISTENT_FOLDS && tuned_ok,
        detail,
    );

    let e = &research.evidence;
    let edge = e.excess_sharpe.unwrap_or(0.0);
    check(
        "beats_luck",
        format!(
            "Better than luck would manage in {} {}",
            e.trials,
            if e.trials == 1 { "try" } else { "tries" }
        ),
        e.sharpe > e.luck_sharpe && edge > e.luck_sharpe,
        format!(
            "research Sharpe {:.2}, and {:.2} on its lead over {}; {}",
            e.sharpe,
            edge,
            name(&research.evidence_benchmark),
            if e.trials == 1 {
                "with a single try, both only need to be above zero".to_string()
            } else {
                format!(
                    "the best of {} strategies with no skill would be expected to show {:.2}",
                    e.trials, e.luck_sharpe
                )
            }
        ),
    );

    let (r, f) = (
        e.prob_beats_benchmark.unwrap_or(0.0),
        final_test.evidence.prob_beats_benchmark.unwrap_or(0.0),
    );
    check(
        "confident",
        "The lead is large next to its uncertainty".into(),
        r >= MIN_CONFIDENCE_RESEARCH && f >= MIN_CONFIDENCE_FINAL,
        format!(
            "{:.0}% confidence of beating the harder benchmark in research (needs {:.0}%) and {:.0}% in the final test (needs {:.0}%); the final Sharpe could be anywhere from {:.2} to {:.2}",
            floor_pct(r),
            MIN_CONFIDENCE_RESEARCH * 100.0,
            floor_pct(f),
            MIN_CONFIDENCE_FINAL * 100.0,
            final_test.evidence.ci95[0],
            final_test.evidence.ci95[1]
        ),
    );

    let made = |r: &BacktestResult| r.metrics.trades + r.metrics.open_positions;
    check(
        "enough_trades",
        "Enough trades to judge".into(),
        made(research) >= MIN_TRADES_RESEARCH && made(final_test) >= MIN_TRADES_FINAL,
        format!(
            "{} in research (needs {MIN_TRADES_RESEARCH}) and {} in the final test (needs {MIN_TRADES_FINAL})",
            made(research),
            made(final_test)
        ),
    );

    let days = (final_test.end - final_test.start) / crate::bar::DAY;
    check(
        "long_enough",
        "At least a year of unseen data".into(),
        days >= MIN_FINAL_DAYS,
        format!("the final test covers {days} days"),
    );

    let lost_both =
        research.metrics.total_return_pct < 0.0 && final_test.metrics.total_return_pct < 0.0;
    let idle = research.fills.is_empty();
    let failed: Vec<&Check> = checks.iter().filter(|c| !c.passed).collect();
    let (outcome, label, summary) = if idle {
        (
            Outcome::NotWorthPursuing,
            "Not worth pursuing",
            "The rules never traded.".to_string(),
        )
    } else if lost_both {
        (
            Outcome::NotWorthPursuing,
            "Not worth pursuing",
            "It lost money in the research period and again in the final test.".to_string(),
        )
    } else if trailed_twice {
        (
            Outcome::NotWorthPursuing,
            "Not worth pursuing",
            "It trailed simply holding, on both return and Sharpe, in the research period and again in the final test.".to_string(),
        )
    } else if failed.is_empty() {
        (
            Outcome::WorthPursuing,
            "Worth pursuing",
            "It passed every check, including on data nobody had looked at. That earns it more testing, such as paper trading. It doesn't promise a profit.".to_string(),
        )
    } else {
        (
            Outcome::NotProven,
            "Not proven",
            format!(
                "It failed {} of {} checks. The data doesn't show an edge, and doesn't rule one out.",
                failed.len(),
                checks.len()
            ),
        )
    };
    Verdict {
        outcome,
        label: label.into(),
        summary,
        checks,
        rules_version: RULES_VERSION,
    }
}

/// Whether the strategy beat a benchmark on both return and Sharpe, and whether it trailed on
/// both. More return for more risk, or less risk for less return, is neither.
fn compare(r: &BacktestResult, b: &Benchmark) -> (bool, bool) {
    let (dr, ds) = (
        r.metrics.total_return_pct - b.metrics.total_return_pct,
        r.metrics.sharpe - b.metrics.sharpe,
    );
    (dr > 0.0 && ds > 0.0, dr < 0.0 && ds < 0.0)
}

/// Rounded down, so 94.6% never reads as meeting a 95% bar.
fn floor_pct(p: f64) -> f64 {
    (p * 100.0).floor()
}

fn name(benchmark: &str) -> String {
    if benchmark == crate::backtest::EQUAL_WEIGHT {
        "equal weight".into()
    } else {
        benchmark.into()
    }
}

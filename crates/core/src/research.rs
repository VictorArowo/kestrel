//! The research protocol: reserve the last part of history before anyone looks, then open it once.

use serde::{Deserialize, Serialize};

use crate::backtest::{self, BacktestConfig, BacktestResult};
use crate::bar::DAY;
use crate::eval::Market;
use crate::optimize::slice_metrics;
use crate::strategy::Strategy;
use crate::verdict::{self, Verdict, WalkForwardSummary};

/// Which dates research may use and which are locked away for the final test.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Windows {
    pub start: i64,
    pub research_end: i64,
    pub final_start: i64,
    pub final_end: i64,
}

/// Reserves the last 20% of the span, or a year if that's longer, but never more than 40%, so a
/// short history still leaves something to research.
pub fn reserve(start: i64, end: i64) -> Result<Windows, String> {
    let days = (end - start) / DAY;
    if days < 365 {
        return Err(
            "use at least a year of history, so there's enough to research and to hold back".into(),
        );
    }
    let held = (days / 5).max(365).min(days * 2 / 5);
    let final_start = end - (held - 1) * DAY;
    Ok(Windows {
        start,
        research_end: final_start - DAY,
        final_start,
        final_end: end,
    })
}

#[derive(Debug, Clone, Serialize)]
pub struct Stretch {
    pub start: i64,
    pub end: i64,
    pub return_pct: f64,
    pub equal_weight_return_pct: f64,
    pub beat: bool,
}

/// The research period cut into roughly yearly stretches, with the strategy unchanged throughout.
#[derive(Debug, Clone, Serialize)]
pub struct Consistency {
    pub folds: Vec<Stretch>,
    pub beating: usize,
}

pub fn consistency(r: &BacktestResult) -> Consistency {
    let n = r.equity.len();
    let years = (r.end - r.start) as f64 / (365.25 * DAY as f64);
    let count = (years.round() as usize).clamp(3, 10).min(n / 2).max(1);
    let folds: Vec<Stretch> = (0..count)
        .map(|i| {
            let (a, b) = (n * i / count, n * (i + 1) / count);
            let mine = slice_metrics(&r.equity, a, b).total_return_pct;
            let own = slice_metrics(&r.equal_weight.equity, a, b).total_return_pct;
            Stretch {
                start: r.equity[a].t,
                end: r.equity[b - 1].t,
                return_pct: mine,
                equal_weight_return_pct: own,
                beat: mine > own,
            }
        })
        .collect();
    Consistency {
        beating: folds.iter().filter(|f| f.beat).count(),
        folds,
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct FinalTest {
    pub windows: Windows,
    pub research: BacktestResult,
    /// Starts from cash on the first day of the window.
    #[serde(rename = "final")]
    pub final_test: BacktestResult,
    pub consistency: Consistency,
    pub walk_forward: Option<WalkForwardSummary>,
    pub verdict: Verdict,
}

/// Runs a strategy over both periods and judges it. `cfg` supplies everything but the dates;
/// `cfg.trials` is how many variants the idea has been through.
pub fn final_test(
    s: &Strategy,
    market: &Market,
    cfg: &BacktestConfig,
    windows: Windows,
    walk_forward: Option<WalkForwardSummary>,
) -> Result<FinalTest, String> {
    let research = backtest::run(
        s,
        market,
        &BacktestConfig {
            start: windows.start,
            end: windows.research_end,
            ..cfg.clone()
        },
    )?;
    let final_test = backtest::run(
        s,
        market,
        &BacktestConfig {
            start: windows.final_start,
            end: windows.final_end,
            // One strategy, chosen beforehand, looked at once.
            trials: 1,
            ..cfg.clone()
        },
    )?;
    let consistency = consistency(&research);
    let verdict = verdict::judge(&research, &final_test, &consistency, walk_forward.as_ref());
    Ok(FinalTest {
        windows,
        research,
        final_test,
        consistency,
        walk_forward,
        verdict,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn held_days(span: i64) -> i64 {
        let w = reserve(0, span * DAY).unwrap();
        assert_eq!(w.final_start, w.research_end + DAY);
        assert_eq!(w.final_end, span * DAY);
        (w.final_end - w.final_start) / DAY + 1
    }

    #[test]
    fn reserves_a_fifth_or_a_year() {
        assert_eq!(held_days(3650), 730);
        assert_eq!(held_days(1500), 365);
        assert_eq!(held_days(700), 280);
        assert!(reserve(0, 300 * DAY).is_err());
    }
}
